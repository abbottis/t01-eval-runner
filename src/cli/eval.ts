import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { FxRate, type RoutePrice } from "../../contracts/index.ts";
import { type Runtime, runScreen, type TaskAdapter } from "../controller/screen.ts";
import { DockerGraderRunner } from "../grading/docker-runner.ts";
import { SuiteGrader } from "../grading/suite-grader.ts";
import { N8nAdapter } from "../n8n/adapter.ts";
import { PI_IMAGES, PiAdapter } from "../pi/adapter.ts";
import { loadProfile } from "../profile/load.ts";
import { fetchModelEntry, routePriceFromEntry } from "../provider/openrouter-models.ts";
import { loadSuite, readSuiteLock } from "../suite/load.ts";
import { readProviderKey } from "./read-provider-key.ts";

/**
 * `npm run eval -- --profile <pfad> --suite <pfad> (--lock <pfad> | --dev) --fx-eur-per-usd <kurs> --fx-source <text>
 *   [--task A2 ...] [--key-file <pfad>] [--out runs]`
 *
 * Screen nach Konzept 3.2. Der Schlüssel kommt aus der Umgebungsvariable des Profils oder aus --key-file
 * und wird nie ausgegeben. Der Wechselkurs wird ausdrücklich angegeben und im Ergebnis gespeichert.
 */

// Adapter je Ausführungsweg: n8n seit B.2, Pi (A2 mit Rechenwerkzeugen, A6 mit Node) seit B.3; pi_n8n (A7) folgt.
// Ohne passenden Adapter stoppt der Lauf vor dem ersten Kandidatenrequest.
const ADAPTERS: Partial<Record<Runtime, TaskAdapter>> = {
  n8n: new N8nAdapter(),
  pi: new PiAdapter({ image: PI_IMAGES.pi }),
  pi_container: new PiAdapter({ image: PI_IMAGES.pi_container }),
};

function runnerState(): { version: string; commit: string } {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  let commit = "unbekannt";
  try {
    commit = git("rev-parse", "HEAD");
    // Ein veränderter Arbeitsstand ist kein Commit-Stand und wird so gekennzeichnet (Konzept 12.3)
    if (git("status", "--porcelain", "--untracked-files=no")) commit += "+dirty";
  } catch {
    /* außerhalb eines Git-Checkouts bleibt der Stand unbekannt */
  }
  return { version: process.env.npm_package_version ?? "unbekannt", commit };
}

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

  const envName = profile.profile.provider.api_key_env;
  const apiKey = values["key-file"] ? await readProviderKey(resolve(values["key-file"])) : process.env[envName];
  if (!apiKey) {
    console.error(`Kein Schlüssel: Umgebungsvariable ${envName} fehlt und --key-file nicht angegeben`);
    return 2;
  }

  // Je Aufgabe ein SuiteGrader: deterministische Grader und das Judge-Material isoliert im Container ohne Netz,
  // Judges über den Proxy (Etappe C.1).
  const graderRunner = new DockerGraderRunner();
  const judges = suite.manifest.judges;
  const graders = Object.fromEntries(
    suite.manifest.tasks.map((t) => [t.task_id, new SuiteGrader({ runner: graderRunner, scoring: suite.manifest.scoring, ...(judges ? { judges } : {}) })]),
  );
  // Judgetarife wie beim Kandidaten aus /models; fehlt einer, lehnt die Startregel ab
  const judgePrices: Record<string, RoutePrice> = {};
  for (const j of judges?.judges ?? []) {
    const e = await fetchModelEntry(baseUrl, j.model);
    if (e) judgePrices[j.judge_id] = routePriceFromEntry(e, `${baseUrl}/models`, new Date().toISOString());
  }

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
    runner: runnerState(),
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
