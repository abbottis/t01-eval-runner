import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Ledger, type RejectionRow, type RequestRow, type TrialInit } from "../accounting/ledger.ts";
import { buildEstimateComparison, type EstimateComparison, renderComparisonMarkdown } from "../reporting/estimate-comparison.ts";

/**
 * `npm run estimate-report -- --run <laufordner> [--run …] [--out <ordner>]`
 *
 * Auswertung der Inputschätzung (Schattenbetrieb v0.1.3, ab v0.2.0 auch für Screens): volle gegen inkrementelle Inputschätzung je Modell über alle angegebenen
 * Läufe, Rückfallgründe, Unterschätzungen, Reserve, abgelehnte Requests mit der Entscheidung der anderen Regel und die
 * Nachrechnung jeder Limitentscheidung aus dem Kostenbuch. Offline, ohne Modell- oder Netzaufruf; das Kostenbuch wird
 * als Kopie gelesen und bleibt unverändert. Schreibt `estimate-report.json` und `estimate-report.md`.
 */

export interface EstimateReportDeps {
  log?: (s: string) => void;
  err?: (s: string) => void;
  now?: () => number;
}

const USAGE = "Aufruf: npm run estimate-report -- --run <laufordner> [--run …] [--out <ordner>]";

interface LedgerData {
  requests: RequestRow[];
  rejections: RejectionRow[];
  trials: TrialInit[];
}

async function readLedgerCopy(dir: string): Promise<LedgerData> {
  const src = join(dir, "ledger.sqlite");
  await stat(src);
  const tmp = await mkdtemp(join(tmpdir(), "t01-estimate-"));
  try {
    await copyFile(src, join(tmp, "ledger.sqlite"));
    for (const ext of ["-wal", "-shm"]) await copyFile(src + ext, join(tmp, `ledger.sqlite${ext}`)).catch(() => undefined);
    const ledger = new Ledger(join(tmp, "ledger.sqlite"));
    try {
      const ids = ledger.listExperimentIds();
      return {
        requests: ids.flatMap((id) => ledger.listRequests(id)),
        rejections: ids.flatMap((id) => ledger.listRejections(id)),
        trials: ids.flatMap((id) => ledger.listTrials(id)),
      };
    } finally {
      ledger.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export interface RunInfo {
  run: string;
  profile_id: string | null;
  model: string | null;
  runner_version: string | null;
  estimate_gate: string | null;
  requests: number;
  rejections: number;
}

/** Automatisch prüfbare Abnahmekriterien für Schritt 2 (Plan v0.1.3, Abschnitt 8: Kriterien 1, 2 und 4) je Kandidatenmodell */
export interface Acceptance {
  model: string;
  /** 1. Keine Unterschätzung der inkrementellen Schätzung */
  no_underestimation: boolean;
  /** 2. Minimum der Reserve ≥ 0 */
  reserve_min_non_negative: boolean;
  /** 4. Jede Limitentscheidung nachgerechnet, keine Abweichung */
  decisions_reproduced: boolean;
}

export function acceptance(c: EstimateComparison, failedTrials: Set<string>, trialModel: Map<string, string>): Acceptance[] {
  return c.models
    .filter((m) => m.role === "candidate" && m.with_estimates > 0)
    .map((m) => ({
      model: m.model,
      no_underestimation: m.incremental.underestimated === 0,
      reserve_min_non_negative: m.incremental.reserve_min !== null && m.incremental.reserve_min >= 0,
      decisions_reproduced: ![...failedTrials].some((t) => trialModel.get(t) === m.model),
    }));
}

const yes = (b: boolean) => (b ? "ja" : "nein");

export async function runEstimateReport(argv: string[], deps: EstimateReportDeps = {}): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const now = deps.now ?? Date.now;
  let values: { run?: string[]; out?: string };
  try {
    ({ values } = parseArgs({ args: argv, options: { run: { type: "string", multiple: true }, out: { type: "string" } }, strict: true }));
  } catch (e) {
    err(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  if (!values.run?.length) {
    err(USAGE);
    return 2;
  }
  const all: LedgerData = { requests: [], rejections: [], trials: [] };
  const runs: RunInfo[] = [];
  const runOfTrial = new Map<string, string>();
  for (const arg of values.run) {
    const dir = resolve(arg);
    let data: LedgerData;
    try {
      data = await readLedgerCopy(dir);
    } catch {
      err(`kein Kostenbuch: ${join(dir, "ledger.sqlite")}`);
      return 2;
    }
    // Laufstand aus report.json, falls vorhanden (nicht nötig für die Zahlen)
    let manifest: any = null;
    try {
      manifest = JSON.parse(await readFile(join(dir, "report.json"), "utf8")).manifest ?? null;
    } catch {
      /* Lauf ohne Bericht: nur Kostenbuch */
    }
    const label = basename(dir);
    for (const t of data.trials) runOfTrial.set(t.trial_id, label);
    runs.push({
      run: label,
      profile_id: manifest?.profile_id ?? null,
      model: manifest?.model ?? null,
      runner_version: manifest?.runner_version ?? null,
      estimate_gate: manifest?.tokenizer?.estimate_gate ?? (data.requests.some((r) => r.est_full !== null) ? null : "vor v0.1.3"),
      requests: data.requests.length,
      rejections: data.rejections.length,
    });
    all.requests.push(...data.requests);
    all.rejections.push(...data.rejections);
    all.trials.push(...data.trials);
  }
  const comparison = buildEstimateComparison(all.requests, all.rejections, all.trials);
  const trialModel = new Map(all.trials.map((t) => [t.trial_id, t.model]));
  const failedTrials = new Set(comparison.checks.failures.map((f) => f.trial_id));
  const acc = acceptance(comparison, failedTrials, trialModel);

  const outDir = resolve(values.out ?? join("runs", `estimate-report-${new Date(now()).toISOString().replace(/[:.]/g, "-")}`));
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "estimate-report.json"), `${JSON.stringify({ generated_at: new Date(now()).toISOString(), runs, acceptance: acc, ...comparison }, null, 2)}\n`);
  const md: string[] = ["# Schätzvergleich Inputschätzung", "", `Erzeugt ${new Date(now()).toISOString()} ohne Modell- oder Netzaufruf aus den Kostenbüchern.`, "", "## Läufe", "", "| Lauf | Profil | Modell | Runner | Gate | Requests | Ablehnungen |", "|---|---|---|---|---|---:|---:|"];
  for (const r of runs) md.push(`| ${r.run} | ${r.profile_id ?? "–"} | ${r.model ?? "–"} | ${r.runner_version ?? "–"} | ${r.estimate_gate ?? "–"} | ${r.requests} | ${r.rejections} |`);
  md.push("", "## Abnahmekriterien (automatisch prüfbar)", "", "Kriterien 1, 2 und 4 aus dem Plan v0.1.3, Abschnitt 8. Kriterium 3 (Rückfälle erklärt) und 5 (Entscheidung) bleiben redaktionell.", "", "| Modell | 1. keine Unterschätzung (inkrementell) | 2. Reserve-Minimum ≥ 0 | 4. Entscheidungen nachgerechnet |", "|---|---|---|---|");
  for (const a of acc) md.push(`| ${a.model} | ${yes(a.no_underestimation)} | ${yes(a.reserve_min_non_negative)} | ${yes(a.decisions_reproduced)} |`);
  if (!acc.length) md.push("| – | keine Kandidatenrequests mit beiden Schätzungen | | |");
  md.push("", "## Schätzvergleich", "", ...renderComparisonMarkdown(comparison, { runLabel: (t) => `${runOfTrial.get(t) ?? ""} ${t}`.trim() }), "");
  await writeFile(join(outDir, "estimate-report.md"), `${md.join("\n")}\n`);
  log(JSON.stringify({ out_dir: outDir, runs: runs.length, acceptance: acc, checks: { total: comparison.checks.total, failed: comparison.checks.failed, undetermined: comparison.checks.undetermined } }));
  return comparison.available ? 0 : 3;
}
