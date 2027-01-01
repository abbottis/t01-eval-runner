import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BudgetConfig } from "../../contracts/profile.ts";
import type { z } from "zod";
import type { ExperimentRow, RequestRow } from "../accounting/ledger.ts";
import { eurLimitToNanoUsd, nanoUsdToEur } from "../accounting/money.ts";
import type { Profile } from "../../contracts/index.ts";
import type { RunManifest } from "../reporting/report.ts";
import type { ScreenResult, TrialRecord } from "./screen.ts";

/**
 * Verify-Fortsetzung (Konzept 3.2, 7.1, 7.4 „Vor der Verify-Fortsetzung“, Abnahmetest 31; Runner v0.3.0).
 * Reine Prüf- und Rechenfunktionen ohne Modell- oder Netzaufruf; den Ablauf steuert `runScreen` mit `verify`.
 *
 * - Der Screen desselben Experiments wird im Ausgabeordner gefunden; keiner, mehrere oder ein unvollständiger
 *   verhindern den Start vor dem ersten Kandidatenrequest.
 * - Bedingungen müssen unverändert sein (Suite, Modell, Route, Thinking, Tokenizer, Outputreserve, Judges,
 *   Grader-Images, Budgets). Ein anderer Preis ist nur ein Hinweis (Konzept 7.1: Datum und Backend).
 * - Runner: Der Screen muss mit einer Version laufen, deren Trialpfad dem aktuellen gleicht (Entscheidung Tobias
 *   2026-12-23: Verify v0.3.0 auf Screens v0.2.0 mit Nachweis „Trialpfad unverändert“, siehe SPEC 16j; seit v0.4.0
 *   beginnt der Nachweis neu, siehe SPEC 16p).
 * - Startregel: keine offene Abrechnung, Prognose nach 7.4 gegen Teil- und Gesamtbudget, Restzeit aus 240 Minuten.
 */

type Budget = z.infer<typeof BudgetConfig>;

/**
 * Runner-Versionen, deren Trialpfad (Proxy, Schätzung, Reservierung, Adapter, Grader, Judges) dem aktuellen gleicht.
 * v0.4.0 ändert die Testbedingungen absichtlich (Limits genannt, Bewertung am Limit, Ausführungsschritt; Konzept 1.7):
 * Screens von v0.2.0 bis v0.3.5 sind nicht fortsetzbar. Nachweis ab hier: tests/trial-path-v040.test.ts.
 */
export const TRIAL_PATH_COMPATIBLE_RUNNERS: readonly string[] = ["0.4.0"];

/** Runden eines Verify einschließlich Screen (Konzept 7.1): Screen = Runde 1, Verify ergänzt 2 und 3 */
export const VERIFY_ROUNDS: readonly number[] = [2, 3];

export const verifyTrialId = (experimentId: string, round: number, taskId: string) => `${experimentId}-r${round}-${taskId}`;

/** Prüfsumme des Profils ohne Betriebsart (`experiment.preset` ändert sich zwischen Screen und Verify) */
export function profileSha256(profile: Profile): string {
  const copy = JSON.parse(JSON.stringify(profile)) as { experiment: Record<string, unknown> };
  delete copy.experiment["preset"];
  return createHash("sha256").update(canonical(copy)).digest("hex");
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export interface RunInfo {
  dir: string;
  run_id: string;
  results: ScreenResult;
  manifest: RunManifest | null;
}

/** Läufe eines Experiments im Ausgabeordner: Screens (`screen-…`) und Verify-Läufe (`verify-…`) mit `results.json`. */
export async function findExperimentRuns(outRoot: string, experimentId: string): Promise<{ screens: RunInfo[]; verifies: RunInfo[] }> {
  const screens: RunInfo[] = [];
  const verifies: RunInfo[] = [];
  const entries = await readdir(outRoot, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory() || !/^(screen|verify)-/.test(e.name)) continue;
    const dir = join(outRoot, e.name);
    const results = await readFile(join(dir, "results.json"), "utf8").then((t) => JSON.parse(t) as ScreenResult).catch(() => null);
    if (!results || results.experiment_id !== experimentId) continue;
    const manifest = await readFile(join(dir, "report.json"), "utf8").then((t) => (JSON.parse(t) as { manifest: RunManifest }).manifest).catch(() => null);
    (e.name.startsWith("screen-") ? screens : verifies).push({ dir, run_id: results.run_id, results, manifest });
  }
  screens.sort((a, b) => a.run_id.localeCompare(b.run_id));
  verifies.sort((a, b) => a.run_id.localeCompare(b.run_id));
  return { screens, verifies };
}

/** Vollständiger, gültig ausgeführter Screen (Konzept 3.2): alle Aufgaben der Suite gestartet, kein Stopp. */
export function screenBlockers(screen: RunInfo, suiteTaskIds: string[]): string[] {
  const r = screen.results;
  const out: string[] = [];
  if (!r.started) out.push(`Screen ${r.run_id} wurde nicht gestartet`);
  if (r.stop_reason) out.push(`Screen ${r.run_id} endete mit Stoppgrund: ${r.stop_reason}`);
  if (!screen.manifest) out.push(`Screen ${r.run_id} ohne report.json`);
  else if ((screen.manifest.preset ?? "screen") !== "screen") out.push(`Lauf ${r.run_id} ist kein Screen`);
  const ids = r.trials.map((t) => t.task_id);
  const missing = suiteTaskIds.filter((id) => !ids.includes(id));
  if (missing.length) out.push(`Screen ${r.run_id} ist unvollständig (fehlend: ${missing.join(", ")}); ein Teilscreen reicht nicht`);
  const notStarted = r.trials.filter((t) => t.trial_id === null).map((t) => t.task_id);
  if (notStarted.length) out.push(`Screen ${r.run_id}: Trials nicht gestartet (${notStarted.join(", ")})`);
  return out;
}

export interface ConditionCheck {
  blockers: string[];
  warnings: string[];
}

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/**
 * Unveränderte Bedingungen (Konzept 3.2, 7.1): Manifest des Screens gegen den aufgelösten Verify-Stand.
 * Budgets werden gegen die im Kostenbuch gespeicherten Grenzen geprüft (sie stehen nicht im Manifest bis v0.2.0).
 */
export function compareConditions(screen: RunManifest, current: RunManifest, experiment: ExperimentRow, budget: Budget): ConditionCheck {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const diff = (label: string, a: unknown, b: unknown) => {
    if (!same(a, b)) blockers.push(`${label} geändert (Screen ${canonical(a)}, jetzt ${canonical(b)})`);
  };
  diff("Suite", screen.suite, current.suite);
  diff("Profil", screen.profile_id, current.profile_id);
  diff("Modell", screen.model, current.model);
  diff("Route", screen.route ?? null, current.route ?? null);
  diff("Thinking", screen.thinking ?? null, current.thinking ?? null);
  diff("Reasoning-Steuerung", screen.reasoning_cap ?? null, current.reasoning_cap ?? null);
  const tok = (m: RunManifest) => ({
    candidate: m.tokenizer?.candidate ?? null,
    judges: m.tokenizer?.judges ?? null,
    judge_table_version: m.tokenizer?.judge_table_version ?? null,
    estimate_gate: m.tokenizer?.estimate_gate ?? null,
    estimate_rule: m.tokenizer?.estimate_rule ?? null,
    continuation_margin: m.tokenizer?.continuation_margin ?? null,
  });
  diff("Inputschätzung", tok(screen), tok(current));
  diff("Mindest-Output", screen.output_reserve_tokens ?? 0, current.output_reserve_tokens ?? 0);
  // v0.4.0: genannte Limits und Bewertung am Limit sind Testbedingungen; ein Screen ohne sie wird nicht fortgesetzt
  diff("Limitregel", screen.trial_limits ?? null, current.trial_limits ?? null);
  diff("Ausführungsschritt", screen.execution_tasks ?? [], current.execution_tasks ?? []);
  diff("Judge-Paar", screen.judges ?? null, current.judges ?? null);
  const images = (m: RunManifest) => (m.grader_images ?? []).map((i) => ({ kind: i.kind, image_id: i.image_id })).sort((a, b) => a.kind.localeCompare(b.kind));
  diff("Grader-Images", images(screen), images(current));
  if (screen.profile_sha256 && current.profile_sha256) diff("Profil-Prüfsumme", screen.profile_sha256, current.profile_sha256);

  const limits = {
    candidate: eurLimitToNanoUsd(budget.candidate_max, experiment.eur_per_usd),
    judge: eurLimitToNanoUsd(budget.judge_max, experiment.eur_per_usd),
    setup: eurLimitToNanoUsd(budget.setup_max, experiment.eur_per_usd),
    total: eurLimitToNanoUsd(budget.max_total, experiment.eur_per_usd),
  };
  const stored = { candidate: experiment.candidate_limit_nano, judge: experiment.judge_limit_nano, setup: experiment.setup_limit_nano, total: experiment.total_limit_nano };
  if (!same(limits, stored)) blockers.push("Budgets im Profil weichen vom Kostenbuch des Experiments ab");

  if (!TRIAL_PATH_COMPATIBLE_RUNNERS.includes(screen.runner_version)) {
    blockers.push(`Screen lief mit Runner ${screen.runner_version}; Trialpfad nicht als unverändert nachgewiesen (zulässig: ${TRIAL_PATH_COMPATIBLE_RUNNERS.join(", ")})`);
  } else if (screen.runner_version !== current.runner_version) {
    warnings.push(`Screen mit Runner ${screen.runner_version}, Verify mit ${current.runner_version}; Trialpfad unverändert (SPEC 16j)`);
  }
  const p = (m: RunManifest) => ({ unit: m.price.unit, input: m.price.input, output: m.price.output, cache_read: m.price.cache_read ?? null, cache_write: m.price.cache_write ?? null, request_fee: m.price.request_fee });
  if (!same(p(screen), p(current))) warnings.push(`Tarif der Route geändert seit dem Screen (Screen ${canonical(p(screen))}, jetzt ${canonical(p(current))})`);
  return { blockers, warnings };
}

export interface VerifyForecastDetail {
  ok: boolean;
  reasons: string[];
  /** Kandidatenkosten des Screens (abgerechnet) */
  c_screen_eur: number;
  judge_screen_eur: number;
  /** bisher verbuchte Kosten des Experiments je Rolle (Screen und frühere Verify-Läufe) */
  spent_eur: { candidate: number; judge: number; setup: number };
  trials_left: number;
  /** Sicherheitsfaktor der Restprognose (Profil, Konzept: 1,5) */
  safety_factor: number;
  /** Prognose der verbleibenden Trials: Screen-Kosten je Trial × verbleibende Trials × Sicherheitsfaktor */
  candidate_remaining_plan_eur: number;
  candidate_plan_total_eur: number;
  judge_remaining_plan_eur: number;
  judge_plan_total_eur: number;
  total_plan_eur: number;
  open_requests: number;
  active_minutes_used: number;
  active_minutes_left: number;
  /** Zeitplan der verbleibenden Trials aus der aktiven Screenzeit */
  minutes_plan: number;
}

/**
 * Startregel der Fortsetzung (Konzept 7.4 „Vor der Verify-Fortsetzung“, Abnahmetest 31). Für den ersten Verify-Lauf
 * gilt genau C_remaining_plan = 2 × C_screen × 1,5. Ein erneuter Aufruf nach einem Abbruch rechnet dieselbe Regel
 * anteilig für die noch fehlenden Trials und zählt bereits verbuchte Kosten einmal.
 */
export function forecastContinuation(input: {
  requests: ReadonlyArray<RequestRow>;
  screenRunId: string;
  screenTrials: number;
  trialsLeft: number;
  eurPerUsd: number;
  budget: Budget;
  activeMinutesUsed: number;
  screenActiveMinutes: number;
  /** aktive Gesamtzeit des Experiments (Profil `active_deadline_total_minutes`, Konzept: 240) */
  totalMinutes: number;
}): VerifyForecastDetail {
  const { requests, budget, eurPerUsd } = input;
  const eur = (rows: ReadonlyArray<RequestRow>) => nanoUsdToEur(rows.reduce((s, r) => s + (r.cost_nano ?? 0), 0), eurPerUsd);
  const settled = requests.filter((r) => r.status === "settled");
  const open = requests.filter((r) => r.status !== "settled");
  const screenRows = settled.filter((r) => r.run_id === input.screenRunId);
  const cScreen = eur(screenRows.filter((r) => r.role === "candidate"));
  const jScreen = eur(screenRows.filter((r) => r.role === "judge"));
  const spent = { candidate: eur(settled.filter((r) => r.role === "candidate")), judge: eur(settled.filter((r) => r.role === "judge")), setup: eur(settled.filter((r) => r.role === "setup")) };
  const share = input.screenTrials > 0 ? input.trialsLeft / input.screenTrials : 0;
  const f = budget.verify_remaining_safety_factor;
  const candRemaining = cScreen * share * f;
  const judgeRemaining = jScreen * share * f;
  const candTotal = spent.candidate + candRemaining;
  const judgeTotal = spent.judge + judgeRemaining;
  const total = candTotal + judgeTotal + spent.setup;
  const minutesLeft = Math.max(0, input.totalMinutes - input.activeMinutesUsed);
  const minutesPlan = input.screenActiveMinutes * share;

  const reasons: string[] = [];
  if (open.length) reasons.push(`offene Abrechnung im Experiment (${open.length} Requests); zuerst npm run settle-open`);
  if (candTotal > budget.candidate_max) reasons.push(`Kandidatenprognose ${candTotal.toFixed(2)} EUR > ${budget.candidate_max.toFixed(2)} EUR`);
  if (judgeTotal > budget.judge_max) reasons.push(`Judgeprognose ${judgeTotal.toFixed(2)} EUR > ${budget.judge_max.toFixed(2)} EUR`);
  if (total > budget.max_total) reasons.push(`Gesamtprognose ${total.toFixed(2)} EUR > ${budget.max_total.toFixed(2)} EUR`);
  if (input.trialsLeft === 0) reasons.push("alle Verify-Trials sind bereits ausgeführt; keine vierte Runde");
  if (minutesPlan > minutesLeft) reasons.push(`Zeitplan ${minutesPlan.toFixed(0)} Min. > verbleibende aktive Zeit ${minutesLeft.toFixed(0)} Min.`);
  return {
    ok: reasons.length === 0,
    reasons,
    c_screen_eur: cScreen,
    judge_screen_eur: jScreen,
    spent_eur: spent,
    trials_left: input.trialsLeft,
    safety_factor: f,
    candidate_remaining_plan_eur: candRemaining,
    candidate_plan_total_eur: candTotal,
    judge_remaining_plan_eur: judgeRemaining,
    judge_plan_total_eur: judgeTotal,
    total_plan_eur: total,
    open_requests: open.length,
    active_minutes_used: input.activeMinutesUsed,
    active_minutes_left: minutesLeft,
    minutes_plan: minutesPlan,
  };
}

/** Start eines Laufs aus seiner Lauf-ID (`screen-2026-12-23T13-24-06-776Z` → Epoch ms) */
export function runStartMs(runId: string): number | null {
  const m = /-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(runId);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : null;
}

/**
 * Aktive Laufzeit eines Laufs: Start (Lauf-ID) bis Bericht (`generated_at`), einschließlich Bewertung und Nachführung.
 * Zeit zwischen Läufen zählt nicht (Konzept 7.1). Ohne Angaben: Summe der Trialdauern.
 */
export function activeMs(run: RunInfo): number {
  const start = runStartMs(run.run_id);
  const end = run.manifest ? Date.parse(run.manifest.generated_at) : Number.NaN;
  if (start !== null && Number.isFinite(end) && end >= start) return end - start;
  return run.results.trials.reduce((s, t) => s + (t.elapsed_ms ?? 0), 0);
}

/** Datensatz eines Verify-Trials, der im Kostenbuch steht, aber ohne Ergebnis blieb (Lauf abgebrochen): zählt, wird nicht ersetzt */
export function orphanRecord(base: Omit<TrialRecord, "status" | "reason">, trialId: string): TrialRecord {
  return { ...base, trial_id: trialId, status: "infra_error", reason: "Trial im Kostenbuch ohne Ergebnisdatensatz (Lauf abgebrochen); zählt und wird nicht ersetzt" };
}
