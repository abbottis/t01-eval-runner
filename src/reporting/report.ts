import { mkdir, writeFile } from "node:fs/promises";
import type { ResolvedGraderImage } from "../sandbox/grader-images.ts";
import { join } from "node:path";
import type { FxRate, RoutePrice, TrialStatus } from "../../contracts/index.ts";
import type { Ledger, RejectionRow, RequestRow, Role } from "../accounting/ledger.ts";
import { nanoToUsd, nanoUsdToEur } from "../accounting/money.ts";
import type { SuiteProvenance } from "../suite/load.ts";
import { effectiveStatus, type ReviewList } from "./review.ts";
import { isBudgetStop } from "./verify-summary.ts";
import { buildEstimateComparison, type EstimateComparison, LIMIT_CODES, renderComparisonMarkdown } from "./estimate-comparison.ts";

/**
 * Offline-Bericht aus dem Kostenbuch (Abnahmetests 9 und 16): liest nur lokale Rohdaten,
 * ruft kein Modell und kein Netz auf. Dieselben Daten speisen JSON, CSV und Markdown.
 * Unbekannte Werte bleiben `null`, nie 0.
 */

export interface RunManifest {
  runner_version: string;
  runner_commit: string;
  /** Laufzeitimages der Grader mit Versionen und Image-ID (C.4/R2); fehlt bei Läufen ohne Grader-Images */
  grader_images?: ResolvedGraderImage[];
  suite: { suite_id: string; suite_version: string; package_sha256: string; provenance: SuiteProvenance };
  profile_id: string;
  model: string;
  /** Betriebsart (Konzept 7.1); fehlt in Läufen vor C.5 */
  preset?: string;
  /** Thinking-Vorgabe des Profils (Konzept 3.4); fehlt in Läufen vor C.5 */
  thinking?: { mode: string; effort?: string };
  /** Providerroute des Kandidaten (Konzept 3.1): feste Reihenfolge ohne Fallback oder null = frei; fehlt in Läufen bis 2411dd4 */
  route?: { provider_order: string[] | null };
  /** Wie verbindlich der Reasoning-Deckel auf der Kandidatenroute war (Befund C.6); fehlt in Läufen vor f0dac66+1 */
  reasoning_cap?: { control: "budget" | "effort" | "unknown" | "off" };
  /** Tokenizer-Faktoren des Laufs (Konzept 7.4): Kandidat aus dem Profil, Judges aus der Runner-Tabelle; fehlt in Läufen bis 55a5075 */
  tokenizer?: TokenizerManifest;
  /** Mindest-Output je Kandidatenrequest für die Kostenreservierung (Profil `model.output_reserve_tokens`, ab v0.1.4; fehlt = 0) */
  output_reserve_tokens?: number;
  /**
   * Limitregel des Laufs (ab v0.4.0, Konzept 7.2 und 6.3): Die Aufgabenlimits stehen im Rahmenprompt und als Standzeile
   * an jedem Werkzeugergebnis; ein Versuch am Aufgabenlimit wird bewertet und bleibt nicht bestanden. Fehlt in Läufen
   * bis v0.3.5: Dort kannten die Kandidaten die Limits nicht, und ein Abbruch blieb ohne Bewertung.
   */
  trial_limits?: { disclosed: boolean; graded_at_limit: boolean };
  /** Aufgaben, deren Prüfer einen Ausführungsschritt ohne Suite verlangen (ab v0.4.0, Konzept 6.4) */
  execution_tasks?: string[];
  /** Festes Judge-Paar des Laufs (Konzept 6.1, 11.2); null ohne Judges, fehlt in Läufen vor C.5 */
  judges?: { pair_id: string; pair_version: string; judges: Array<{ judge_id: string; model: string }> } | null;
  price: RoutePrice;
  fx: FxRate;
  /** Prüfsumme des Profils ohne Betriebsart (ab v0.3.0), für den Vergleich Screen → Verify */
  profile_sha256?: string;
  /** Verify-Fortsetzung (ab v0.3.0): Bezug auf den Screen, Startregel, Runden; fehlt beim Screen */
  verify?: VerifyManifest;
  generated_at: string;
}

export interface VerifyManifest {
  screen_run_id: string;
  screen_runner_version: string;
  screen_runner_commit: string;
  /** Pfad des gemeinsamen Kostenbuchs relativ zum Verify-Ordner */
  ledger_path: string;
  ledger_backup: string | null;
  rounds: number[];
  prior_verify_runs: string[];
  executed_trial_ids: string[];
  forecast: import("../controller/verify.ts").VerifyForecastDetail;
  condition_warnings: string[];
}

export interface TokenizerManifest {
  /** offset: fester Aufschlag je Request (ab v0.1.2; fehlt in älteren Manifesten = 0) */
  candidate: { model: string; factor: number; offset?: number; provisional: boolean };
  judges: Array<{ model: string; factor: number; source: "table" | "fallback" }>;
  /** Version der Judge-Faktortabelle im Runner */
  judge_table_version: string;
  /** Entscheidende Inputschätzung (ab v0.1.3; fehlt in älteren Manifesten = full; ab v0.2.0 immer incremental) */
  estimate_gate?: "full" | "incremental";
  /** Inkrementelle Schätzung wurde je Request mitprotokolliert, ohne zu entscheiden (v0.1.3, v0.1.4) */
  incremental_shadow?: boolean;
  /** Fundstelle der verbindlichen Schätzregel (ab v0.2.0); fehlt sie bei Gate incremental, war es der Prüfmodus v0.1.3/v0.1.4 */
  estimate_rule?: string;
  /** Sicherheitszuschlag je Fortsetzung in Token (ab v0.2.0) */
  continuation_margin?: number;
}

export interface RoleBudget {
  role: Role;
  limit_usd: number;
  settled_usd: number;
  /** Reserviert oder offen (pending): zählt gegen das Budget, ist aber nicht abgerechnet. */
  open_usd: number;
  remaining_usd: number;
}

export interface TrialSummary {
  trial_id: string;
  task_id: string;
  role: Role;
  /** null bei Judge-Einträgen: Sie haben keinen eigenen Trialstatus, ihr Urteil steht beim Kandidatentrial */
  status: TrialStatus | null;
  /** Automatischer Status; nur vorhanden, wenn eine menschliche Prüfung über `status` entschieden hat (ab v0.3.2) */
  status_automatic?: TrialStatus;
  requests: number;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cost_usd: number | null;
  open_requests: number;
  cost_sources: string[];
  /** Requests, deren Output den Höchstwert erreichte und fast nur aus Reasoning bestand (SPEC, Punkt 12) */
  reasoning_exhausted: number;
  /** Antworten mit abgerechnetem Output über dem gesendeten max_tokens (Route hält die Grenze nicht ein, ab v0.1.4) */
  output_over_limit: number;
  /** Letzte Ablehnung an einer Trialgrenze (Input, Output, Requests) mit allen Entscheidungswerten; null ohne (ab v0.1.3) */
  limit_stop: RejectionRow | null;
  /** Antworten, die am Höchstwert je Antwort endeten (finish_reason length; ab v0.4.0, in älteren Kostenbüchern 0) */
  responses_at_cap: number;
  /** Davon ohne Text und ohne Werkzeugaufruf, also ohne verwertbaren Inhalt (Konzept 7.2; ab v0.4.0) */
  responses_without_content: number;
}

export interface ReportData {
  manifest: RunManifest;
  budget: {
    currency_note: string;
    eur_per_usd: number;
    roles: RoleBudget[];
    total: { limit_usd: number; settled_usd: number; open_usd: number; remaining_usd: number; settled_eur: number; open_eur: number };
    stop_reason: string | null;
    /** Andere Läufe im selben Kostenbuch (Verify-Fortsetzung), deren Kosten dieser Screen-Bericht nicht enthält (ab v0.3.2) */
    excluded_runs?: string[];
  };
  status_counts: Record<TrialStatus, number>;
  /**
   * Erfolgszahlen (Konzept 6.2, Abnahmetest 39): Solange eine Bestehensentscheidung offen ist, sind Quote und
   * Kosten je Erfolg vorläufig; offene Fälle zählen weder als Erfolg noch als Misserfolg.
   * Abgebrochene Trials bleiben im Nenner (Konzept 6.3, ab v0.3.3); vorher fehlten sie und die Quote war zu hoch.
   */
  outcome: {
    passed: number;
    failed: number;
    pending_review: number;
    /** Abgebrochene Trials, davon `budget_stops` an der Budgetgrenze des Experiments (sagt nichts über das Modell) */
    aborted: number;
    budget_stops: number;
    /** Nenner der Quote: gestartete Trials ohne Infrastrukturfehler (bestanden, nicht bestanden, abgebrochen, offen) */
    attempted: number;
    /** Bestanden / `attempted`; null, solange ein Fall offen ist */
    success_rate: number | null;
    /** Untergrenze bei offenen Fällen: bestanden / `attempted`; nur zur Orientierung */
    success_rate_provisional_min: number | null;
    /** Kandidatenkosten je Erfolg in USD; null bei offenen Fällen oder ohne Erfolg */
    cost_per_success_usd: number | null;
    final: boolean;
  };
  trials: TrialSummary[];
  requests: RequestRow[];
  /** Abgelehnte Reservierungen (ab v0.1.3; leer in älteren Kostenbüchern) */
  rejections: RejectionRow[];
  /** Schätzvergleich voll gegen inkrementell und Nachrechnung der Limitentscheidungen (ab v0.1.3) */
  estimate_comparison: EstimateComparison;
}

/** Anteil Reasoning am Output, ab dem ein Request mit ausgeschöpftem Höchstwert als „vom Reasoning aufgebraucht“ gilt. */
export const REASONING_EXHAUSTED_SHARE = 0.95;

/**
 * Output erreichte das gesendete `max_tokens` und bestand fast nur aus Reasoning: Für Inhalt blieb kaum etwas
 * (Befund A1, 2026-11-08). Nur ein Vermerk; der Trialstatus bleibt unverändert.
 */
export function isReasoningExhausted(r: Pick<RequestRow, "status" | "output_tokens" | "reasoning_tokens" | "max_output_tokens">): boolean {
  if (r.status !== "settled" || r.output_tokens === null || r.reasoning_tokens === null || r.output_tokens === 0) return false;
  return r.output_tokens >= r.max_output_tokens && r.reasoning_tokens >= REASONING_EXHAUSTED_SHARE * r.output_tokens;
}

const sumOrNull = (vals: (number | null)[]): number | null => (vals.some((v) => v === null) ? null : vals.reduce<number>((a, b) => a + (b ?? 0), 0));

export interface ReportScope {
  /**
   * Nur dieser Lauf (Screen, v0.3.2): Eine Verify-Fortsetzung bucht in dasselbe Kostenbuch; ein später neu erzeugter
   * Screen-Bericht darf ihre Requests, Trials, Ablehnungen und einen Stopp daraus nicht enthalten.
   * Fehlt die Angabe (Verify), gilt der Bericht für das ganze Experiment.
   */
  run?: { run_id: string; stop_reason: string | null };
  /** Prüfliste mit menschlichen Prüfungen; ihr Ergebnis gilt für alle Zählungen (v0.3.2) */
  review?: ReviewList;
  /** Grund je Trial aus `results.json`, um Abbrüche an der Budgetgrenze auszuweisen (v0.3.3) */
  reasons?: Record<string, string | null>;
}

export function buildReport(
  ledger: Ledger,
  experimentId: string,
  manifest: RunManifest,
  trialStatuses: Record<string, TrialStatus>,
  scope: ReportScope = {},
): ReportData {
  const e = ledger.getExperiment(experimentId);
  if (!e) throw new Error(`Experiment ${experimentId} nicht im Kostenbuch`);
  const run = scope.run;
  const inScope = (r: { run_id: string | null }) => !run || r.run_id === run.run_id;
  const allTrials = ledger.listTrials(experimentId);
  const requests = ledger.listRequests(experimentId).filter(inScope);
  const trials = allTrials.filter(inScope);
  const rejections = ledger.listRejections(experimentId).filter(inScope);
  const excludedRuns = [...new Set(allTrials.filter((t) => !inScope(t)).map((t) => t.run_id))].sort();
  const humans = new Map((scope.review?.items ?? []).map((i) => [i.trial_id, i.human]));

  const roles: RoleBudget[] = (["candidate", "judge", "setup"] as Role[]).map((role) => {
    const rows = requests.filter((r) => r.role === role);
    const settled = rows.filter((r) => r.status === "settled").reduce((s, r) => s + (r.cost_nano ?? 0), 0);
    const open = rows.filter((r) => r.status !== "settled").reduce((s, r) => s + r.reserved_nano, 0);
    const limit = { candidate: e.candidate_limit_nano, judge: e.judge_limit_nano, setup: e.setup_limit_nano }[role];
    return { role, limit_usd: nanoToUsd(limit), settled_usd: nanoToUsd(settled), open_usd: nanoToUsd(open), remaining_usd: nanoToUsd(limit - settled - open) };
  });
  const settledAll = requests.filter((r) => r.status === "settled").reduce((s, r) => s + (r.cost_nano ?? 0), 0);
  const openAll = requests.filter((r) => r.status !== "settled").reduce((s, r) => s + r.reserved_nano, 0);

  const trialSummaries: TrialSummary[] = trials.map((t) => {
    const rows = requests.filter((r) => r.trial_id === t.trial_id);
    const settled = rows.filter((r) => r.status === "settled");
    const open = rows.length - settled.length;
    const automatic = t.role === "candidate" ? (trialStatuses[t.trial_id] ?? "not_run") : null;
    const human = automatic === null ? null : humans.get(t.trial_id);
    const status = automatic === null ? null : effectiveStatus(automatic, human);
    // Auch bei gleichem Ergebnis: Das Feld zeigt, dass eine Prüfung entschieden hat
    const decidedByHuman = human && (status === "passed" || status === "failed");
    return {
      trial_id: t.trial_id,
      task_id: t.task_id,
      role: t.role,
      status,
      ...(decidedByHuman ? { status_automatic: automatic! } : {}),
      requests: rows.length,
      // Solange ein Request offen ist, ist die Summe unbekannt
      input_tokens: open ? null : sumOrNull(settled.map((r) => r.input_tokens)),
      output_tokens: open ? null : sumOrNull(settled.map((r) => r.output_tokens)),
      reasoning_tokens: open ? null : sumOrNull(settled.map((r) => r.reasoning_tokens)),
      cost_usd: open ? null : nanoToUsd(settled.reduce((s, r) => s + (r.cost_nano ?? 0), 0)),
      open_requests: open,
      cost_sources: [...new Set(rows.map((r) => r.cost_source))].sort(),
      reasoning_exhausted: rows.filter(isReasoningExhausted).length,
      output_over_limit: rows.filter((r) => r.output_over_limit === 1).length,
      limit_stop: rejections.filter((x) => x.trial_id === t.trial_id && (LIMIT_CODES as readonly string[]).includes(x.code)).at(-1) ?? null,
      responses_at_cap: rows.filter((r) => r.finish_reason === "length").length,
      responses_without_content: rows.filter((r) => r.finish_reason === "length" && r.response_has_content === 0 && r.response_has_tool_call === 0).length,
    };
  });

  const status_counts = { passed: 0, failed: 0, limit_stopped: 0, infra_error: 0, not_run: 0, pending_review: 0 } as Record<TrialStatus, number>;
  for (const t of trialSummaries) if (t.status) status_counts[t.status]++;
  const passed = status_counts.passed;
  const attempted = passed + status_counts.failed + status_counts.limit_stopped + status_counts.pending_review;
  const pending = status_counts.pending_review;
  const candidateCost = trialSummaries.filter((t) => t.role === "candidate").map((t) => t.cost_usd);
  const candidateUsd = candidateCost.some((c) => c === null) ? null : candidateCost.reduce<number>((a, b) => a + (b ?? 0), 0);
  const outcome: ReportData["outcome"] = {
    passed,
    failed: status_counts.failed,
    pending_review: pending,
    aborted: status_counts.limit_stopped,
    budget_stops: trialSummaries.filter((t) => t.status && isBudgetStop({ status: t.status, reason: scope.reasons?.[t.trial_id] ?? null })).length,
    attempted,
    success_rate: pending === 0 && attempted > 0 ? passed / attempted : null,
    success_rate_provisional_min: pending > 0 ? passed / attempted : null,
    cost_per_success_usd: pending === 0 && passed > 0 && candidateUsd !== null ? candidateUsd / passed : null,
    final: pending === 0,
  };

  return {
    manifest,
    budget: {
      currency_note: "Buchung in USD; EUR-Werte mit gespeichertem Kurs umgerechnet",
      eur_per_usd: e.eur_per_usd,
      roles,
      total: {
        limit_usd: nanoToUsd(e.total_limit_nano),
        settled_usd: nanoToUsd(settledAll),
        open_usd: nanoToUsd(openAll),
        remaining_usd: nanoToUsd(e.total_limit_nano - settledAll - openAll),
        settled_eur: nanoUsdToEur(settledAll, e.eur_per_usd),
        open_eur: nanoUsdToEur(openAll, e.eur_per_usd),
      },
      // Der Stopp steht am Experiment; mit weiteren Läufen im Kostenbuch gilt der gespeicherte Stoppgrund des eigenen Laufs
      stop_reason: run && excludedRuns.length ? run.stop_reason : e.halted_reason,
      ...(excludedRuns.length ? { excluded_runs: excludedRuns } : {}),
    },
    status_counts,
    outcome,
    trials: trialSummaries,
    requests,
    rejections,
    estimate_comparison: buildEstimateComparison(requests, rejections, trials),
  };
}

const CSV_COLUMNS: (keyof RequestRow)[] = [
  "request_id", "experiment_id", "run_id", "trial_id", "task_id", "stage_id", "role", "model", "status",
  "est_input_tokens", "max_output_tokens", "reserved_nano", "generation_id", "input_tokens", "output_tokens",
  "reasoning_tokens", "cached_input_tokens", "cost_nano", "cost_source", "input_underestimated", "error", "started_ms", "finished_ms",
  "ref_input_tokens", "tokenizer_factor", "tokenizer_offset",
  "history_assistant", "history_reasoning_details", "response_reasoning_details", "upstream_provider",
  "est_full", "est_incremental", "estimate_method", "estimate_reason", "base_request_id", "base_input_tokens", "base_output_tokens",
  "new_ref_tokens", "estimate_gate", "underestimated_full", "underestimated_incremental",
  // v0.2.0: Sicherheitszuschlag
  "margin_tokens",
  // v0.1.4: Reservierung mit Mindest-Output und Überlauf über max_tokens
  "reserved_output_tokens", "output_over_limit",
];

const REJECTION_COLUMNS: (keyof RejectionRow)[] = [
  "rejection_id", "experiment_id", "run_id", "trial_id", "task_id", "stage_id", "role", "code", "message", "est_input_tokens",
  "est_full", "est_incremental", "estimate_method", "estimate_reason", "estimate_gate", "base_request_id", "base_input_tokens",
  "base_output_tokens", "tokenizer_factor", "new_ref_tokens", "margin_tokens", "requested_output_tokens", "reserved_nano", "used_requests", "open_requests",
  "used_input_tokens", "used_input_native", "used_output_tokens", "max_requests", "max_input_tokens", "max_output_tokens", "rejected_ms",
];

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function renderRequestsCsv(data: ReportData): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const r of data.requests) lines.push(CSV_COLUMNS.map((c) => csvCell(r[c])).join(","));
  return `${lines.join("\n")}\n`;
}

/** Abgelehnte Reservierungen, eine Zeile je Ablehnung (ab v0.1.3). */
export function renderRejectionsCsv(data: ReportData): string {
  const lines = [REJECTION_COLUMNS.join(",")];
  for (const r of data.rejections ?? []) lines.push(REJECTION_COLUMNS.map((c) => csvCell(r[c])).join(","));
  return `${lines.join("\n")}\n`;
}

const fmt = (v: number | null, digits = 4) => (v === null ? "unbekannt" : v.toFixed(digits));
const int = (v: number | null) => (v === null ? "unbekannt" : String(v));

const de = (v: number, digits: number) => v.toFixed(digits).replace(".", ",");

/** Quote mit ausgeschriebenen Zahlen, z. B. „1 von 7 (14,3 %); 6 der 7 Trials abgebrochen“ (v0.3.3) */
export function successRateText(data: Pick<ReportData, "outcome" | "status_counts">): string {
  const o = data.outcome;
  if (o.attempted === 0) return "unbekannt, kein Trial mit Ergebnis";
  const share = `${o.passed} von ${o.attempted} (${de((o.passed / o.attempted) * 100, 1)} %)`;
  const budget = o.budget_stops ? `, darunter ${o.budget_stops} an der Budgetgrenze des Experiments (sagt nichts über das Modell)` : "";
  const aborted = o.aborted ? `; ${o.aborted} der ${o.attempted} Trials abgebrochen${budget}` : "";
  const outside = [
    ...(data.status_counts.infra_error ? [`${data.status_counts.infra_error} Infrastrukturfehler`] : []),
    ...(data.status_counts.not_run ? [`${data.status_counts.not_run} nicht ausgeführt`] : []),
  ];
  const excluded = outside.length ? `; nicht mitgezählt: ${outside.join(", ")}` : "";
  return `${o.final ? "" : "vorläufig, mindestens "}${share}${aborted}${o.final ? "" : `; ${o.pending_review} offen`}${excluded}`;
}

export function renderMarkdown(data: ReportData): string {
  const m = data.manifest;
  const b = data.budget;
  const out: string[] = [];
  out.push(`# Kostenbericht ${data.requests[0]?.experiment_id ?? ""}`.trim(), "");
  out.push("## Stand", "");
  out.push(`- Runner: ${m.runner_version} (${m.runner_commit})`);
  const prov = m.suite.provenance.mode === "locked" ? `Release ${m.suite.provenance.release}, Commit ${m.suite.provenance.commit}` : "UNVERÖFFENTLICHTER Entwicklungsstand";
  out.push(`- Suite: ${m.suite.suite_id} ${m.suite.suite_version}, ${prov}, Paket ${m.suite.package_sha256}`);
  out.push(`- Profil: ${m.profile_id}, Modell ${m.model}${m.route ? `, Route ${routeText(m.route)}` : ""}`);
  out.push(`- Tarif: ${m.price.input} / ${m.price.output} USD ${m.price.unit === "per_token" ? "pro Token" : "pro Million"} (Quelle: ${m.price.source}, ${m.price.retrieved_at})`);
  out.push(`- Kurs: 1 USD = ${m.fx.eur_per_usd} EUR (Quelle: ${m.fx.source}, ${m.fx.retrieved_at})`, "");
  out.push("## Budget (Betreiber)", "");
  out.push("| Teilbudget | Grenze USD | abgerechnet USD | offen/reserviert USD | verbleibend USD |", "|---|---:|---:|---:|---:|");
  for (const r of b.roles) out.push(`| ${r.role} | ${fmt(r.limit_usd)} | ${fmt(r.settled_usd)} | ${fmt(r.open_usd)} | ${fmt(r.remaining_usd)} |`);
  out.push(`| **gesamt** | ${fmt(b.total.limit_usd)} | ${fmt(b.total.settled_usd)} | ${fmt(b.total.open_usd)} | ${fmt(b.total.remaining_usd)} |`, "");
  out.push(`Abgerechnet ${b.total.settled_eur.toFixed(4)} EUR, offen ${b.total.open_eur.toFixed(4)} EUR. Stoppgrund: ${b.stop_reason ?? "keiner"}.`, "");
  if (b.excluded_runs?.length) out.push(sharedLedgerSentence(b.excluded_runs), "");
  out.push("## Trials", "");
  const o = data.outcome;
  out.push(`Erfolge: bestanden ${o.passed}, nicht bestanden ${o.failed}, abgebrochen ${o.aborted}, offen ${o.pending_review}. Quote: ${successRateText(data)}. Kosten je Erfolg: ${o.cost_per_success_usd !== null ? `${de(o.cost_per_success_usd, 6)} USD` : !o.final ? "vorläufig, keine endgültige Zahl" : o.passed === 0 ? "kein Erfolg" : "unbekannt"}.`, "");
  out.push(
    `Status: ${Object.entries(data.status_counts).map(([k, v]) => `${k} ${v}`).join(", ")}`,
    "",
    "| Trial | Aufgabe | Rolle | Status | Requests | Input | Output | Reasoning | Reasoning aufgebraucht | über max_tokens | Kosten USD | offen | Kostenquelle |",
    "|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|",
  );

  for (const t of data.trials) {
    out.push(
      `| ${t.trial_id} | ${t.task_id} | ${t.role} | ${t.status ?? "-"}${t.status_automatic ? ` (geprüft; automatisch ${t.status_automatic})` : ""} | ${t.requests} | ${int(t.input_tokens)} | ${int(t.output_tokens)} | ${int(t.reasoning_tokens)} | ${t.reasoning_exhausted} | ${t.output_over_limit} | ${fmt(t.cost_usd, 6)} | ${t.open_requests} | ${t.cost_sources.join(", ")} |`,
    );
  }
  out.push("");
  if (data.estimate_comparison) out.push("## Schätzvergleich", "", ...renderComparisonMarkdown(data.estimate_comparison), "");
  return out.join("\n");
}

export async function writeReport(dir: string, data: ReportData): Promise<string[]> {
  await mkdir(dir, { recursive: true });
  const files: [string, string][] = [
    ["report.json", `${JSON.stringify(data, null, 2)}\n`],
    ["requests.csv", renderRequestsCsv(data)],
    ["report.md", renderMarkdown(data)],
    ["rejections.csv", renderRejectionsCsv(data)],
  ];
  for (const [name, content] of files) await writeFile(join(dir, name), content);
  return files.map(([n]) => join(dir, n));
}

/** Hinweis im Screen-Bericht, wenn eine Verify-Fortsetzung dasselbe Kostenbuch nutzt (v0.3.2) */
export function sharedLedgerSentence(runs: string[]): string {
  return `Beträge und Trials nur dieses Laufs. Das Kostenbuch enthält auch ${runs.join(", ")}; Budget und Kosten des ganzen Experiments stehen im Verify-Bericht.`;
}

/** Kandidatenroute für Bericht und Methodik. */
export function routeText(route: { provider_order: string[] | null }): string {
  return route.provider_order ? `${route.provider_order.join(", ")} (fest, ohne Fallback)` : "frei (OpenRouter wählt den Anbieter)";
}
