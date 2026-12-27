import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { FxRate } from "../../contracts/index.ts";
import { loadCalibrationConfig } from "../calibration/config.ts";
import { type CalibrationMode, runCalibration } from "../calibration/run.ts";
import { GuardedGraderRunner } from "../grading/artifact-guard.ts";
import { DockerGraderRunner } from "../grading/docker-runner.ts";
import { GraderImageMissing, graderImageKinds, resolveGraderImages } from "../sandbox/grader-images.ts";
import { resolveJudgeRoutes } from "../provider/judge-routes.ts";
import { loadSuite, readSuiteLock } from "../suite/load.ts";
import { keyBlocker } from "../provider/openrouter-key.ts";
import { readProviderKey } from "./read-provider-key.ts";
import { gitCommit, runnerState } from "./runner-state.ts";

/**
 * `npm run calibrate -- --suite <pfad> (--lock <pfad> | --dev) --config <kalibrierung.yaml>
 *   --fx-eur-per-usd <kurs> --fx-source <text> [--mode vorpruefung | kalibrierung] [--items <id> ...] [--key-file <pfad>] [--out runs]`
 *
 * Ausdrücklicher, bezahlter Bewertungsauftrag (Abnahmetest 40): bewertet vorhandene Kalibrierartefakte mit beiden
 * Judges und vergleicht mit den Referenzurteilen (Abnahmetest 45). Ohne diesen Befehl bewertet nichts nach.
 * Standardmodus ist die Vorprüfung.
 */

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      suite: { type: "string" },
      lock: { type: "string" },
      dev: { type: "boolean", default: false },
      config: { type: "string" },
      mode: { type: "string", default: "vorpruefung" },
      items: { type: "string", multiple: true },
      "key-file": { type: "string" },
      "fx-eur-per-usd": { type: "string" },
      "fx-source": { type: "string" },
      out: { type: "string", default: "runs" },
    },
  });
  const mode = values.mode as CalibrationMode;
  if (!values.suite || (!values.lock && !values.dev) || !values.config || !values["fx-eur-per-usd"] || !values["fx-source"] || !["vorpruefung", "kalibrierung"].includes(mode)) {
    console.error("Aufruf: calibrate --suite <pfad> (--lock <pfad> | --dev) --config <kalibrierung.yaml> --fx-eur-per-usd <kurs> --fx-source <text> [--mode vorpruefung | kalibrierung] [--items <id> ...] [--key-file <pfad>] [--out runs]");
    return 64;
  }

  const config = await loadCalibrationConfig(resolve(values.config));
  const suiteDir = resolve(values.suite);
  const suite = await loadSuite({
    dir: suiteDir,
    ...(values.lock ? { lock: await readSuiteLock(resolve(values.lock)) } : {}),
    devMode: values.dev,
  });
  const fx = FxRate.parse({ eur_per_usd: Number(values["fx-eur-per-usd"]), source: values["fx-source"], retrieved_at: new Date().toISOString() });
  const baseUrl = config.provider.base_url;

  // Judgetarife und Thinking-Prüfung wie im Screen: bei fester Route der Endpunktpreis
  const routes = await resolveJudgeRoutes(baseUrl, suite.manifest.judges);
  if (routes.blockers.length) {
    console.error(`nicht gestartet: ${routes.blockers.join("; ")}`);
    return 3;
  }

  // Grader-Images vor dem ersten Judge-Aufruf auflösen (C.4/R2); Kalibrierung nutzt dieselben Grader wie der Screen
  let graderImages: Awaited<ReturnType<typeof resolveGraderImages>>;
  try {
    graderImages = await resolveGraderImages(graderImageKinds(suite.manifest.tasks));
  } catch (e) {
    if (e instanceof GraderImageMissing) {
      console.error(`nicht gestartet: ${e.message}`);
      return 3;
    }
    throw e;
  }

  const envName = config.provider.api_key_env;
  const apiKey = values["key-file"] ? await readProviderKey(resolve(values["key-file"])) : process.env[envName];
  if (!apiKey) {
    console.error(`Kein Schlüssel: Umgebungsvariable ${envName} fehlt und --key-file nicht angegeben`);
    return 2;
  }
  const keyProblem = await keyBlocker(baseUrl, apiKey, config.budget_eur / fx.eur_per_usd);
  if (keyProblem) {
    console.error(`nicht gestartet: ${keyProblem}`);
    return 3;
  }

  const result = await runCalibration({
    suite,
    suiteDir,
    config,
    mode,
    ...(values.items ? { itemIds: values.items } : {}),
    fx,
    apiKey,
    upstreamBaseUrl: baseUrl,
    judgePrices: routes.prices,
    graderRunner: new GuardedGraderRunner(new DockerGraderRunner({ images: graderImages }), { warn: (s) => console.error(s) }),
    outRoot: resolve(values.out),
    runner: { ...runnerState(), grader_images: Object.values(graderImages) },
    suiteCommit: suite.provenance.mode === "dev_unreleased" ? gitCommit(suiteDir) : null,
  });
  const t = result.report.totals;
  console.log(JSON.stringify({ run_id: result.run_id, out_dir: result.out_dir, started: result.started, stop_reason: result.stop_reason, calls: t.calls, cost_eur: t.cost_eur }, null, 2));
  return result.started ? 0 : 3;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
