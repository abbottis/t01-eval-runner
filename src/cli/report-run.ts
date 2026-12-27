import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SuiteManifest } from "../../contracts/index.ts";
import { Ledger } from "../accounting/ledger.ts";
import { mergedReviews, type ScreenResult } from "../controller/screen.ts";
import { loadSettlements } from "../accounting/settlement-files.ts";
import { loadAbortedWork } from "../reporting/aborted-grades.ts";
import { writeRunReport } from "../reporting/bundle.ts";
import type { TaskInfo } from "../reporting/dataset.ts";
import { buildReport, type ReportData } from "../reporting/report.ts";
import { buildReviewList, loadHumanReviews } from "../reporting/review.ts";
import { formatIssues } from "../util/zod-issues.ts";
import { runnerState } from "./runner-state.ts";

/**
 * `npm run report -- --run <laufordner> [--suite <pfad>]`
 *
 * Neuauswertung eines vorhandenen Laufs aus Rohdaten (Abnahmetest 16, 40): liest `results.json`, `ledger.sqlite`,
 * den Laufstand aus `report.json`, menschliche Prüfungen aus `reviews/` und, falls vorhanden, den Arbeitsstand
 * abgebrochener Trials aus `aborted-grades.json` (v0.3.4), und schreibt alle Berichtsdateien neu.
 * Kein Modell-, Provider- oder Netzaufruf. `--suite` liefert Bereich und Titel für Läufe vor C.5.
 */

export interface ReportDeps {
  renderer?: { version: string; commit: string };
  log?: (s: string) => void;
  err?: (s: string) => void;
}

export async function runReport(argv: string[], deps: ReportDeps = {}): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const { values } = parseArgs({ args: argv, options: { run: { type: "string" }, suite: { type: "string" } }, strict: true });
  if (!values.run) {
    err("Aufruf: npm run report -- --run <laufordner> [--suite <pfad>]");
    return 2;
  }
  const dir = resolve(values.run);
  const result = JSON.parse(await readFile(join(dir, "results.json"), "utf8")) as ScreenResult;
  if (!result.started) {
    err(`Lauf ${result.run_id} wurde nicht gestartet; es gibt keinen Bericht (${result.stop_reason ?? "ohne Grund"})`);
    return 3;
  }
  // Laufstand (Runner, Suite, Profil, Tarif, Kurs) bleibt der des ursprünglichen Laufs
  const previous = JSON.parse(await readFile(join(dir, "report.json"), "utf8")) as ReportData;
  const taskInfo = new Map<string, TaskInfo>();
  if (values.suite) {
    const raw = JSON.parse(await readFile(join(resolve(values.suite), "manifest.json"), "utf8"));
    const parsed = SuiteManifest.safeParse(raw);
    if (!parsed.success) {
      err(formatIssues("manifest.json", parsed.error).join("\n"));
      return 2;
    }
    for (const t of parsed.data.tasks) taskInfo.set(t.task_id, { task_id: t.task_id, title: t.title, area: t.area });
  }
  const statuses = Object.fromEntries(result.trials.filter((t) => t.trial_id).map((t) => [t.trial_id!, t.status]));
  // Aktuelle Judgeversion = die des Laufs; abweichende Versionen einzelner Trials werden markiert, nie nachbewertet
  const j = result.trials.find((t) => t.grade?.judging?.pair_id)?.grade?.judging;
  const current = j?.pair_id && j.pair_version ? { pair_id: j.pair_id, pair_version: j.pair_version, prompt_sha256: j.prompt_sha256 } : null;
  // Verify: Prüfungen aus dem Screen-Ordner gelten weiter, eigene gehen vor
  const runDirs = result.verify ? [dirname(resolve(dir, result.verify.ledger_path)), dir] : [dir];
  const humanReviews = result.verify ? await mergedReviews(runDirs) : await loadHumanReviews(dir);
  const review = buildReviewList(result.trials, { current, humanReviews });
  // Verify (v0.3.0): gemeinsames Kostenbuch im Screen-Ordner
  const ledgerFile = result.verify ? resolve(dir, result.verify.ledger_path) : join(dir, "ledger.sqlite");
  const ledger = new Ledger(ledgerFile);
  let report: ReportData;
  try {
    report = buildReport(ledger, result.experiment_id, previous.manifest, statuses, {
      review,
      reasons: Object.fromEntries(result.trials.filter((t) => t.trial_id).map((t) => [t.trial_id!, t.reason])),
      // Screen: nur der eigene Lauf, auch wenn ein Verify dasselbe Kostenbuch nutzt; Verify: ganzes Experiment
      ...(result.verify ? {} : { run: { run_id: result.run_id, stop_reason: result.stop_reason } }),
    });
  } finally {
    ledger.close();
  }
  try {
    const settlements = await loadSettlements(dirname(ledgerFile));
    const aborted = await loadAbortedWork(runDirs, result.trials);
    const out = await writeRunReport({ outDir: dir, result, report, review, taskInfo, settlements, ...(aborted ? { aborted } : {}), renderer: deps.renderer ?? runnerState() });
    const failed = Object.entries(out.publication.render_checks).filter(([, v]) => typeof v === "object" && !v.ok).map(([k]) => k);
    log(JSON.stringify({ run_dir: dir, files: out.files.length, render_checks_failed: failed, render_error: out.publication.render_error }));
    return failed.length ? 4 : 0;
  } catch (e) {
    err((e as Error).message);
    return 1;
  }
}
