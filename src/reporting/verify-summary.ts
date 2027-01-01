import type { ResultDataset, ResultRow } from "./dataset.ts";

/**
 * Verify-Übersicht je Aufgabe (Konzept 7.1, 8.4, 10; Runner v0.3.0): drei Versuche einschließlich Screen,
 * bestanden x von n, Median und beobachtete Spanne von Zeit, Kosten und Tokens über alle gestarteten Versuche,
 * Kosten und Tokens je erfolgreichem Versuch (Fehlläufe zählen mit). Bei weniger als zwei Erfolgen kein Medianvergleich
 * der Erfolge. Abgebrochene Versuche zählen bei Zeit und Kosten mit und sind gekennzeichnet; keine P95, keine
 * Zuverlässigkeitsaussage. Rein rechnerisch aus dem Berichtsdatensatz.
 */

export interface Spread {
  median: number;
  min: number;
  max: number;
  n: number;
}

export interface VerifyTaskRow {
  task_id: string;
  title: string;
  area: ResultRow["area"];
  attempts: number;
  started: number;
  passed: number;
  failed: number;
  pending_review: number;
  aborted: number;
  infra_error: number;
  /** Status je Versuch in Reihenfolge (Versuch 1 = Screen) */
  statuses: string[];
  elapsed_seconds: Spread | null;
  cost_eur: Spread | null;
  tokens: Spread | null;
  /** Kandidatenkosten aller Versuche / Erfolge; null ohne Erfolg, bei offenen Kosten oder offenen Urteilen */
  cost_per_success_eur: number | null;
  tokens_per_success: number | null;
  /** Versuche mit vollständig abgerechneten Kosten bzw. bekannten Tokens; unter `started` ist Median und Spanne leer (v0.3.1) */
  cost_settled_attempts: number;
  tokens_known_attempts: number;
  /** Versuche, die an einer Budgetgrenze endeten (nicht am Modell) */
  budget_stops: number;
  /** Kosten mindestens eines Versuchs aus dem Key-Restverbrauch (Tokens unbekannt) */
  key_residual: boolean;
  /** Versuche, über die eine menschliche Prüfung entschieden hat (v0.3.2) */
  human_checked: number;
  /** Von `aborted`: Versuche am Aufgabenlimit, Vermerk „Limit erreicht“ (ab v0.4.0) */
  limit_reached: number;
  /** Punkte über alle Versuche mit Endwert, auch bewertete Versuche am Limit (ab v0.4.0); null ohne Endwert */
  score: Spread | null;
  /** Versuche mit Endwert; unter `started` fehlen Punkte (offen, Abbruch ohne Bewertung, Infrastrukturfehler) */
  score_known_attempts: number;
}

/** Abbruch an einer Budgetgrenze des Experiments (Proxy-Ablehnung `budget_role` oder `budget_total`) */
export function isBudgetStop(r: Pick<ResultRow, "status" | "reason">): boolean {
  return r.status === "limit_stopped" && /^budget_(role|total)\b/.test(r.reason ?? "");
}

export function spread(values: Array<number | null>): Spread | null {
  const v = values.filter((x): x is number => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  const median = v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
  return { median, min: v[0]!, max: v[v.length - 1]!, n: v.length };
}

export function buildVerifySummary(ds: ResultDataset): VerifyTaskRow[] {
  const order = [...new Set(ds.rows.map((r) => r.task_id))];
  return order.map((taskId) => {
    const rs = ds.rows.filter((r) => r.task_id === taskId).sort((a, b) => a.attempt - b.attempt);
    const started = rs.filter((r) => r.trial_id !== null);
    const count = (s: string) => rs.filter((r) => r.status === s).length;
    const passed = count("passed");
    const pending = count("pending_review");
    const costs = started.map((r) => (r.open_requests > 0 ? null : r.cost_eur));
    const tokens = started.map((r) => (r.input_tokens === null || r.output_tokens === null ? null : r.input_tokens + r.output_tokens));
    const allCost = costs.some((c) => c === null) ? null : costs.reduce<number>((a, b) => a + (b ?? 0), 0);
    const allTokens = tokens.some((t) => t === null) ? null : tokens.reduce<number>((a, b) => a + (b ?? 0), 0);
    const final = pending === 0 && passed > 0;
    return {
      task_id: taskId,
      title: rs[0]!.title,
      area: rs[0]!.area,
      attempts: rs.length,
      started: started.length,
      passed,
      failed: count("failed"),
      pending_review: pending,
      aborted: count("limit_stopped"),
      infra_error: count("infra_error"),
      statuses: rs.map((r) => (isBudgetStop(r) ? `${r.status_label} (Budget)` : r.human_decided ? `${r.status_label} (geprüft)` : r.status_label)),
      elapsed_seconds: spread(started.map((r) => r.elapsed_seconds)),
      // v0.3.1: kein Median über einen Teil der Versuche; offen bleibt offen
      cost_eur: allCost === null ? null : spread(costs),
      tokens: allTokens === null ? null : spread(tokens),
      cost_settled_attempts: costs.filter((c) => c !== null).length,
      tokens_known_attempts: tokens.filter((t) => t !== null).length,
      budget_stops: rs.filter(isBudgetStop).length,
      cost_per_success_eur: final && allCost !== null ? allCost / passed : null,
      tokens_per_success: final && allTokens !== null ? allTokens / passed : null,
      key_residual: rs.some((r) => r.cost_sources.includes("key_residual")),
      human_checked: rs.filter((r) => r.human_decided).length,
      limit_reached: rs.filter((r) => r.limit_reached).length,
      score: spread(started.map((r) => r.score ?? null)),
      score_known_attempts: started.filter((r) => r.score != null).length,
    };
  });
}

const VERIFY_COLUMNS: Array<[string, (r: VerifyTaskRow) => unknown]> = [
  ["area", (r) => r.area],
  ["task_id", (r) => r.task_id],
  ["title", (r) => r.title],
  ["attempts", (r) => r.attempts],
  ["started", (r) => r.started],
  ["passed", (r) => r.passed],
  ["failed", (r) => r.failed],
  ["pending_review", (r) => r.pending_review],
  ["aborted", (r) => r.aborted],
  ["infra_error", (r) => r.infra_error],
  ["elapsed_seconds_median", (r) => r.elapsed_seconds?.median],
  ["elapsed_seconds_min", (r) => r.elapsed_seconds?.min],
  ["elapsed_seconds_max", (r) => r.elapsed_seconds?.max],
  ["cost_eur_median", (r) => r.cost_eur?.median],
  ["cost_eur_min", (r) => r.cost_eur?.min],
  ["cost_eur_max", (r) => r.cost_eur?.max],
  ["tokens_median", (r) => r.tokens?.median],
  ["tokens_min", (r) => r.tokens?.min],
  ["tokens_max", (r) => r.tokens?.max],
  ["cost_per_success_eur", (r) => r.cost_per_success_eur],
  ["tokens_per_success", (r) => r.tokens_per_success],
  ["key_residual", (r) => r.key_residual],
  ["cost_settled_attempts", (r) => r.cost_settled_attempts],
  ["tokens_known_attempts", (r) => r.tokens_known_attempts],
  ["budget_stops", (r) => r.budget_stops],
  ["human_checked", (r) => r.human_checked],
  // v0.4.0
  ["limit_reached", (r) => r.limit_reached],
  ["score_median", (r) => r.score?.median],
  ["score_min", (r) => r.score?.min],
  ["score_max", (r) => r.score?.max],
  ["score_known_attempts", (r) => r.score_known_attempts],
];

/** Eine Zeile je Aufgabe; leere Zelle = unbekannt, nie 0. */
export function renderVerifySummaryCsv(rows: VerifyTaskRow[]): string {
  const cell = (v: unknown) => (v === null || v === undefined ? "" : /[",\n;]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return `${[VERIFY_COLUMNS.map(([k]) => k).join(","), ...rows.map((r) => VERIFY_COLUMNS.map(([, f]) => cell(f(r))).join(","))].join("\n")}\n`;
}
