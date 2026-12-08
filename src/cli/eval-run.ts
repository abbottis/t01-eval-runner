import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { FxRate, type GraderImageKind } from "../../contracts/index.ts";
import { type Runtime, runScreen, type ScreenOptions, type TaskAdapter } from "../controller/screen.ts";
import { DockerGraderRunner } from "../grading/docker-runner.ts";
import { GraderImageMissing, graderImageKinds, resolveGraderImages, type ResolvedGraderImage } from "../sandbox/grader-images.ts";
import { type GraderRunner, SuiteGrader } from "../grading/suite-grader.ts";
import { N8nAdapter } from "../n8n/adapter.ts";
import { DockerN8nExecution } from "../n8n/execution.ts";
import { PiN8nAdapter } from "../n8n/pi-n8n-adapter.ts";
import { PI_IMAGES, PiAdapter } from "../pi/adapter.ts";
import { loadProfile } from "../profile/load.ts";
import { resolveJudgeRoutes } from "../provider/judge-routes.ts";
import { keyBlocker } from "../provider/openrouter-key.ts";
import { fetchEndpoints, fetchModelEntry, reasoningRoute, routePriceForProviders, routePriceFromEntry, thinkingOffBlocker } from "../provider/openrouter-models.ts";
import { loadSuite, readSuiteLock } from "../suite/load.ts";
import { readProviderKey } from "./read-provider-key.ts";
import { runnerState } from "./runner-state.ts";

/**
 * `npm run eval -- --profile <name|pfad> [--profiles-dir <pfad>] --suite <pfad> (--lock <pfad> | --dev) --fx-eur-per-usd <kurs> --fx-source <text>
 *   [--task A2 ...] [--key-file <pfad>] [--out runs] [--estimate-gate full|incremental]`
 *
 * `--estimate-gate incremental` (v0.1.3, nur mit --dev, nie mit --lock): Die inkrementelle Inputschätzung entscheidet
 * über Reservierung und Inputlimit, die volle wird protokolliert. Prüfmodus für den Schattenbetrieb, nicht veröffentlichbar.
 *
 * Screen nach Konzept 3.2. Der Schlüssel kommt aus der Umgebungsvariable des Profils oder aus --key-file
 * und wird nie ausgegeben. Der Wechselkurs wird ausdrücklich angegeben und im Ergebnis gespeichert.
 */

/** Profilordner, wenn --profile einen Namen nennt: `../profiles` vom Runnerordner aus (Entscheidung F3). */
export const DEFAULT_PROFILES_DIR = resolve(new URL("../../", import.meta.url).pathname, "../profiles");

/** `--profile` nimmt einen Pfad (mit `/` oder Endung .yaml/.yml) oder einen Profilnamen (`b4a-minimax` → `<dir>/b4a-minimax.yaml`). */
export function resolveProfilePath(value: string, profilesDir?: string): string {
  if (/^[a-z0-9][a-z0-9-]*$/.test(value)) return join(resolve(profilesDir ?? DEFAULT_PROFILES_DIR), `${value}.yaml`);
  return resolve(value);
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Adapter je Ausführungsweg: n8n seit B.2, Pi (A2 mit Rechenwerkzeugen, A6 mit Node) seit B.3, pi_n8n (A7) seit C.4/R3.
 * Ohne passenden Adapter stoppt der Lauf vor dem ersten Kandidatenrequest. */
export function defaultAdapters(): Partial<Record<Runtime, TaskAdapter>> {
  return {
    n8n: new N8nAdapter(),
    pi: new PiAdapter({ image: PI_IMAGES.pi }),
    pi_container: new PiAdapter({ image: PI_IMAGES.pi_container }),
    pi_n8n: new PiN8nAdapter({ execution: new DockerN8nExecution() }),
  };
}

/** Austauschbare Teile für Tests (Abnahmetest 1 ohne Docker); im Betrieb gelten die Standards. */
export interface EvalDeps {
  adapters?: Partial<Record<Runtime, TaskAdapter>>;
  resolveImages?: (kinds: GraderImageKind[]) => Promise<Partial<Record<GraderImageKind, ResolvedGraderImage>>>;
  graderRunner?: (images: Partial<Record<GraderImageKind, ResolvedGraderImage>>) => GraderRunner;
  runner?: ScreenOptions["runner"];
  env?: Record<string, string | undefined>;
  log?: (s: string) => void;
  err?: (s: string) => void;
}

export async function runEval(argv: string[], deps: EvalDeps = {}): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const { values } = parseArgs({
    args: argv,
    options: {
      profile: { type: "string" },
      "profiles-dir": { type: "string" },
      suite: { type: "string" },
      lock: { type: "string" },
      dev: { type: "boolean", default: false },
      task: { type: "string", multiple: true },
      "key-file": { type: "string" },
      "fx-eur-per-usd": { type: "string" },
      "fx-source": { type: "string" },
      out: { type: "string", default: "runs" },
      "estimate-gate": { type: "string", default: "full" },
    },
  });
  if (!values.profile || !values.suite || (!values.lock && !values.dev) || !values["fx-eur-per-usd"] || !values["fx-source"]) {
    err("Aufruf: eval --profile <name|pfad> [--profiles-dir <pfad>] --suite <pfad> (--lock <pfad> | --dev) --fx-eur-per-usd <kurs> --fx-source <text> [--task A2 ...] [--key-file <pfad>] [--out runs] [--estimate-gate full|incremental]");
    return 64;
  }

  // v0.1.3: Die inkrementelle Schätzung darf nur in Prüfläufen entscheiden; veröffentlichte Läufe (--lock) bleiben bei der vollen
  const estimateGate = values["estimate-gate"];
  if (estimateGate !== "full" && estimateGate !== "incremental") {
    err(`--estimate-gate erwartet full oder incremental, nicht ${estimateGate}`);
    return 64;
  }
  if (estimateGate === "incremental" && (values.lock || !values.dev)) {
    err("--estimate-gate incremental ist nur mit --dev und ohne --lock erlaubt (Prüfmodus, nicht veröffentlichbar)");
    return 64;
  }

  const profilePath = resolveProfilePath(values.profile, values["profiles-dir"]);
  if (!(await fileExists(profilePath))) {
    err(`Profil nicht gefunden: ${profilePath}`);
    return 64;
  }
  const profile = await loadProfile(profilePath);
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
    err(`Modell ${profile.profile.model.id} nicht in ${baseUrl}/models gefunden`);
    return 2;
  }
  // Feste Route: Preis des genannten Endpunkts (höchster Wert, falls mehrere), sonst modellweit aus /models
  const order = profile.profile.model.provider_order;
  // Größter Prompt eines einzelnen Requests: höchstens die größte Input-Hülle einer Aufgabe (Preisstaffeln nach Promptgröße)
  const maxPrompt = Math.max(...suite.manifest.tasks.map((t) => t.limits.max_input_tokens));
  let price: ReturnType<typeof routePriceFromEntry>;
  try {
    price = order
      ? routePriceForProviders(entry.id, await fetchEndpoints(baseUrl, entry.id), order, `${baseUrl}/models/${entry.id}/endpoints (${order.join(", ")})`, new Date().toISOString(), maxPrompt)
      : routePriceFromEntry(entry, `${baseUrl}/models`, new Date().toISOString(), maxPrompt);
  } catch (e) {
    err(`nicht gestartet: ${(e as Error).message}`);
    return 3;
  }
  // SPEC 12a: Non-Thinking nur, wenn die Route es erlaubt; Prüfung vor jedem Kandidatenrequest
  const offBlocker = thinkingOffBlocker(entry, profile.profile.model.thinking);
  if (offBlocker) {
    err(`nicht gestartet: ${offBlocker}`);
    return 3;
  }

  const envName = profile.profile.provider.api_key_env;
  const apiKey = values["key-file"] ? await readProviderKey(resolve(values["key-file"])) : (deps.env ?? process.env)[envName];
  if (!apiKey) {
    err(`Kein Schlüssel: Umgebungsvariable ${envName} fehlt und --key-file nicht angegeben`);
    return 2;
  }
  // Schlüssel vor jedem Kandidatenrequest prüfen: abgelaufen, gesperrt oder Restlimit unter dem Budget → kein Start
  const keyProblem = await keyBlocker(baseUrl, apiKey, profile.profile.budget.max_total / fx.eur_per_usd);
  if (keyProblem) {
    err(`nicht gestartet: ${keyProblem}`);
    return 3;
  }

  // Grader-Images der gewählten Aufgaben vor jedem Kandidatenrequest auflösen (C.4/R2, Konzept 12.3)
  const selected = suite.manifest.tasks.filter((t) => !values.task || values.task.includes(t.task_id));
  let graderImages: Awaited<ReturnType<typeof resolveGraderImages>>;
  try {
    graderImages = await (deps.resolveImages ?? resolveGraderImages)(graderImageKinds(selected));
  } catch (e) {
    if (e instanceof GraderImageMissing) {
      err(`nicht gestartet: ${e.message}`);
      return 3;
    }
    throw e;
  }

  // Je Aufgabe ein SuiteGrader: deterministische Grader und das Judge-Material isoliert im Container ohne Netz,
  // Judges über den Proxy (Etappe C.1).
  const graderRunner = deps.graderRunner?.(graderImages) ?? new DockerGraderRunner({ images: graderImages });
  const judges = suite.manifest.judges;
  const graders = Object.fromEntries(
    suite.manifest.tasks.map((t) => [t.task_id, new SuiteGrader({ runner: graderRunner, scoring: suite.manifest.scoring, ...(judges ? { judges } : {}) })]),
  );
  // Judgetarife: bei fester Route der Endpunktpreis, sonst /models; fehlt einer, lehnt die Startregel ab
  const routes = await resolveJudgeRoutes(baseUrl, judges);
  if (routes.blockers.length && selected.some((t) => t.graders.some((g) => g.kind === "judge"))) {
    err(`nicht gestartet: ${routes.blockers.join("; ")}`);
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
    adapters: deps.adapters ?? defaultAdapters(),
    graders,
    // Judgekosten plant runScreen selbst aus dem Manifest (Worst Case)
    planned: { judge_eur: 0, setup_eur: 0 },
    judgePrices,
    reasoningRoute: reasoningRoute(entry),
    outRoot: resolve(values.out),
    runner: { ...(deps.runner ?? runnerState()), grader_images: Object.values(graderImages) },
    ...(values.task ? { taskIds: values.task } : {}),
    estimateGate,
  });
  log(JSON.stringify({ run_id: result.run_id, out_dir: result.out_dir, started: result.started, stop_reason: result.stop_reason, coverage: result.coverage }, null, 2));
  return result.started ? 0 : 3;
}

