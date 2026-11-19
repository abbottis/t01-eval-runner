import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { FxRate } from "../../contracts/index.ts";
import { type Runtime, runScreen, type TaskAdapter } from "../controller/screen.ts";
import { DockerGraderRunner } from "../grading/docker-runner.ts";
import { GraderImageMissing, graderImageKinds, resolveGraderImages } from "../sandbox/grader-images.ts";
import { SuiteGrader } from "../grading/suite-grader.ts";
import { N8nAdapter } from "../n8n/adapter.ts";
import { DockerN8nExecution } from "../n8n/execution.ts";
import { PiN8nAdapter } from "../n8n/pi-n8n-adapter.ts";
import { PI_IMAGES, PiAdapter } from "../pi/adapter.ts";
import { loadProfile } from "../profile/load.ts";
import { resolveJudgeRoutes } from "../provider/judge-routes.ts";
import { fetchModelEntry, routePriceFromEntry, thinkingOffBlocker } from "../provider/openrouter-models.ts";
import { loadSuite, readSuiteLock } from "../suite/load.ts";
import { readProviderKey } from "./read-provider-key.ts";
import { runnerState } from "./runner-state.ts";

/**
 * `npm run eval -- --profile <pfad> --suite <pfad> (--lock <pfad> | --dev) --fx-eur-per-usd <kurs> --fx-source <text>
 *   [--task A2 ...] [--key-file <pfad>] [--out runs]`
 *
 * Screen nach Konzept 3.2. Der Schlüssel kommt aus der Umgebungsvariable des Profils oder aus --key-file
 * und wird nie ausgegeben. Der Wechselkurs wird ausdrücklich angegeben und im Ergebnis gespeichert.
 */

// Adapter je Ausführungsweg: n8n seit B.2, Pi (A2 mit Rechenwerkzeugen, A6 mit Node) seit B.3, pi_n8n (A7) seit C.4/R3.
// Ohne passenden Adapter stoppt der Lauf vor dem ersten Kandidatenrequest.
const ADAPTERS: Partial<Record<Runtime, TaskAdapter>> = {
  n8n: new N8nAdapter(),
  pi: new PiAdapter({ image: PI_IMAGES.pi }),
  pi_container: new PiAdapter({ image: PI_IMAGES.pi_container }),
  pi_n8n: new PiN8nAdapter({ execution: new DockerN8nExecution() }),
};

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      profile: { type: "string" },
      suite: { type: "string" },
      lock: { type: "string" },
      dev: { type: "boolean", default: false },
      task: { type: "string", multiple: true },
      "key-file": { type: "string" },
      "fx-eur-per-usd": { type: "string" },
      "fx-source": { type: "string" },
      out: { type: "string", default: "runs" },
    },
  });
  if (!values.profile || !values.suite || (!values.lock && !values.dev) || !values["fx-eur-per-usd"] || !values["fx-source"]) {
    console.error("Aufruf: eval --profile <pfad> --suite <pfad> (--lock <pfad> | --dev) --fx-eur-per-usd <kurs> --fx-source <text> [--task A2 ...] [--key-file <pfad>] [--out runs]");
    return 64;
  }

  const profile = await loadProfile(resolve(values.profile));
  const suiteDir = resolve(values.suite);
  const suite = await loadSuite({
    dir: suiteDir,
    ...(values.lock ? { lock: await readSuiteLock(resolve(values.lock)) } : {}),
    devMode: values.dev,
  });
  const fx = FxRate.parse({ eur_per_usd: Number(values["fx-eur-per-usd"]), source: values["fx-source"], retrieved_at: new Date().toISOString() });

  const baseUrl = profile.profile.provider.base_url;
  const entry = await fetchModelEntry(baseUrl, profile.profile.model.id);
  if (!entry) {
    console.error(`Modell ${profile.profile.model.id} nicht in ${baseUrl}/models gefunden`);
    return 2;
  }
  const price = routePriceFromEntry(entry, `${baseUrl}/models`, new Date().toISOString());
  // SPEC 12a: Non-Thinking nur, wenn die Route es erlaubt; Prüfung vor jedem Kandidatenrequest
  const offBlocker = thinkingOffBlocker(entry, profile.profile.model.thinking);
  if (offBlocker) {
    console.error(`nicht gestartet: ${offBlocker}`);
    return 3;
  }

  const envName = profile.profile.provider.api_key_env;
  const apiKey = values["key-file"] ? await readProviderKey(resolve(values["key-file"])) : process.env[envName];
  if (!apiKey) {
    console.error(`Kein Schlüssel: Umgebungsvariable ${envName} fehlt und --key-file nicht angegeben`);
    return 2;
  }

  // Grader-Images der gewählten Aufgaben vor jedem Kandidatenrequest auflösen (C.4/R2, Konzept 12.3)
  const selected = suite.manifest.tasks.filter((t) => !values.task || values.task.includes(t.task_id));
  let graderImages: Awaited<ReturnType<typeof resolveGraderImages>>;
  try {
    graderImages = await resolveGraderImages(graderImageKinds(selected));
  } catch (e) {
    if (e instanceof GraderImageMissing) {
      console.error(`nicht gestartet: ${e.message}`);
      return 3;
    }
    throw e;
  }

  // Je Aufgabe ein SuiteGrader: deterministische Grader und das Judge-Material isoliert im Container ohne Netz,
  // Judges über den Proxy (Etappe C.1).
  const graderRunner = new DockerGraderRunner({ images: graderImages });
  const judges = suite.manifest.judges;
  const graders = Object.fromEntries(
    suite.manifest.tasks.map((t) => [t.task_id, new SuiteGrader({ runner: graderRunner, scoring: suite.manifest.scoring, ...(judges ? { judges } : {}) })]),
  );
  // Judgetarife: bei fester Route der Endpunktpreis, sonst /models; fehlt einer, lehnt die Startregel ab
  const routes = await resolveJudgeRoutes(baseUrl, judges);
  if (routes.blockers.length && selected.some((t) => t.graders.some((g) => g.kind === "judge"))) {
    console.error(`nicht gestartet: ${routes.blockers.join("; ")}`);
    return 3;
  }
  const judgePrices = routes.prices;

  const result = await runScreen({
    profile,
    suite,
    suiteDir,
    price,
    fx,
    apiKey,
    upstreamBaseUrl: baseUrl,
    adapters: ADAPTERS,
    graders,
    // Judgekosten plant runScreen selbst aus dem Manifest (Worst Case)
    planned: { judge_eur: 0, setup_eur: 0 },
    judgePrices,
    outRoot: resolve(values.out),
    runner: { ...runnerState(), grader_images: Object.values(graderImages) },
    ...(values.task ? { taskIds: values.task } : {}),
  });
  console.log(JSON.stringify({ run_id: result.run_id, out_dir: result.out_dir, started: result.started, stop_reason: result.stop_reason, coverage: result.coverage }, null, 2));
  return result.started ? 0 : 3;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
