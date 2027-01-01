import type { TaskEntry, TrialStatus } from "../../contracts/index.ts";
import { OUTPUT_OVERRUN_REASON } from "../accounting/ledger.ts";
import { isEvaluated } from "../controller/limit-stop.ts";
import type { TrialRecord } from "../controller/screen.ts";
import { limitStopDetail } from "./estimate-comparison.ts";
import type { ReportData } from "./report.ts";
import { effectiveStatus, type ReviewList } from "./review.ts";

/**
 * Berichtsdatensatz (Konzept 8.3, 11.3): eine Zeile je geplantem Trial. Aus genau diesen Zeilen entstehen
 * `summary.csv`, die Tabellen in Markdown und HTML und die Daten der Diagramme (Abnahmetest 23).
 * Unbekannte Werte bleiben `null`, nie 0. Rein rechnerisch, ohne Modell- und Netzaufruf.
 */

export type Area = TaskEntry["area"];

/** Berichtsbereiche (Konzept 11.1): getrennt, ohne Gesamtsieger (Abnahmetest 21). Reihenfolge = Berichtsreihenfolge. */
export const AREAS: ReadonlyArray<{ id: Area; label: string }> = [
  { id: "knowledge_work", label: "Wissens- und Geschäftsarbeit" },
  { id: "technical", label: "Technik und Automation" },
];

export const STATUS_LABELS: Record<TrialStatus, string> = {
  passed: "bestanden",
  failed: "nicht bestanden",
  pending_review: "vorläufig",
  limit_stopped: "abgebrochen",
  infra_error: "Infrastrukturfehler",
  not_run: "nicht ausgeführt",
};
/** Vermerk für einen Versuch, der an einem Aufgabenlimit endete (ab v0.4.0, Konzept 6.3 und 9): regulärer Fehlschlag */
export const LIMIT_REACHED_LABEL = "Limit erreicht";

export interface ResultRow {
  task_id: string;
  title: string;
  area: Area;
  /** 1-basiert je Aufgabe; im Screen immer 1 */
  attempt: number;
  trial_id: string | null;
  /** Status für alle Zählungen: Ergebnis der menschlichen Prüfung, sonst der automatische Status (v0.3.2) */
  status: TrialStatus;
  status_label: string;
  /** Automatischer Status aus `results.json` */
  status_automatic: TrialStatus;
  /** Eine menschliche Prüfung hat über `status` entschieden */
  human_decided: boolean;
  /** Abbruch durch Zeit-, Token- oder Requestgrenze (Konzept 9): kein Erfolg und kein Kürze- oder Effizienzwert (Abnahmetest 19) */
  aborted: boolean;
  reason: string | null;
  /** automatic, needs_review, checked (menschlich geprüft); null ohne semantische Bewertung */
  review_status: "automatic" | "needs_review" | "checked" | null;
  /** Endwert (technisch plus 1:1-Mittelwert der Judges); null = offen oder nicht bewertet */
  score: number | null;
  max_points: number | null;
  pass_threshold: number | null;
  /** Einzelwerte der Judges in Manifest-Reihenfolge, sichtbar neben dem Mittelwert (Konzept 6.2, 11.2) */
  judges: Array<{ judge_id: string; total: number | null }>;
  judge_diff: number | null;
  criterion_conflicts: string[];
  /** Ausgelöste kritische Flags mit Herkunft, z. B. `invented_quote (judge)` */
  critical_flags: string[];
  /** Menschliche Prüfung, getrennt gespeichert; überschreibt keinen Judgewert */
  human_score: number | null;
  human_pass: boolean | null;
  elapsed_seconds: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cost_usd: number | null;
  cost_eur: number | null;
  cost_sources: string[];
  open_requests: number;
  /** Requests, die ihr max_tokens erreicht haben und fast nur Reasoning enthielten (Inhalt fehlt oder ist abgeschnitten) */
  reasoning_exhausted: number;
  /** Begründung eines Limitabbruchs aus dem Kostenbuch, z. B. verbrauchter Input, Schätzung, Methode (ab v0.1.3) */
  limit_detail: string | null;
  /** Antworten mit Output über dem gesendeten max_tokens (Route hält die Grenze nicht ein, ab v0.1.4) */
  output_over_limit: number;
  /** Aufgabenlimit erreicht (ab v0.4.0): Status bleibt limit_stopped, Vermerk „Limit erreicht“, kein Erfolg */
  limit_reached: boolean;
  /** Gültig ausgeführt und bewertet, zählt zur Abdeckung: bestanden, nicht bestanden, Urteil offen oder bewertet am Limit */
  evaluated: boolean;
  /** Antworten am Höchstwert je Antwort und davon ohne Text und ohne Werkzeugaufruf (ab v0.4.0, Konzept 7.2) */
  responses_at_cap: number;
  responses_without_content: number;
  /** Funde des Arbeitsordner-Schutzes vor der Bewertung (ab v0.4.0, Konzept 6.4); null = kein Fund */
  guard_removed: number | null;
  guard_left: number | null;
  /** A1: Stufe, an der der Ablauf ohne verwertbaren Inhalt endete (ab v0.4.0); null ohne */
  stage_stop: string | null;
}

export interface AreaSummary {
  area: Area;
  label: string;
  task_ids: string[];
  planned: number;
  started: number;
  passed: number;
  failed: number;
  pending_review: number;
  aborted: number;
  infra_error: number;
  not_run: number;
  /** Von `aborted`: Versuche am Aufgabenlimit mit Vermerk „Limit erreicht“ (ab v0.4.0) */
  limit_reached: number;
  /** Kandidatenkosten aller Versuche des Bereichs; null, solange ein Betrag offen ist */
  cost_eur: number | null;
}

export interface ResultDataset {
  rows: ResultRow[];
  areas: AreaSummary[];
}

/** Bereich und Titel je Aufgabe; beim Lauf in den Trialdatensatz geschrieben, bei alten Läufen aus dem Manifest. */
export type TaskInfo = Pick<TaskEntry, "task_id" | "title" | "area">;

const round = (v: number, digits: number) => Number(v.toFixed(digits));

export function buildDataset(records: TrialRecord[], report: ReportData | null, review: ReviewList | null, taskInfo: Map<string, TaskInfo>): ResultDataset {
  const costs = new Map((report?.trials ?? []).filter((t) => t.role === "candidate").map((t) => [t.trial_id, t]));
  const reviews = new Map((review?.items ?? []).map((i) => [i.trial_id, i]));
  const eurPerUsd = report?.budget.eur_per_usd ?? null;
  const attempts = new Map<string, number>();

  const rows = records.map((r): ResultRow => {
    const info = taskInfo.get(r.task_id) ?? (r.area && r.title ? { task_id: r.task_id, title: r.title, area: r.area } : undefined);
    if (!info) throw new Error(`Bereich und Titel fehlen für ${r.task_id} (alter Lauf: Suite angeben)`);
    const attempt = (attempts.get(r.task_id) ?? 0) + 1;
    attempts.set(r.task_id, attempt);
    const cost = r.trial_id ? costs.get(r.trial_id) : undefined;
    const rv = r.trial_id ? reviews.get(r.trial_id) : undefined;
    const judged = r.grade?.judging?.result;
    const sc = r.grade?.score;
    // Ohne Judges gilt der Wert nur, wenn kein Kriterium offen ist; der Graderwert ist sonst eine Zwischensumme
    const score = judged ? judged.total : sc && sc.open_criteria.length === 0 && sc.unaccounted_points === 0 ? sc.total : null;
    const critical = judged?.critical ?? sc?.critical ?? [];
    const costUsd = cost?.cost_usd ?? null;
    const status = effectiveStatus(r.status, rv?.human);
    const limitReached = r.status === "limit_stopped" && r.diagnostics?.limit_reached === true;
    return {
      task_id: r.task_id,
      title: info.title,
      area: info.area,
      attempt,
      trial_id: r.trial_id,
      status,
      status_label: limitReached ? LIMIT_REACHED_LABEL : STATUS_LABELS[status],
      status_automatic: r.status,
      human_decided: Boolean(rv?.human) && (status === "passed" || status === "failed"),
      aborted: r.status === "limit_stopped",
      reason: r.reason,
      review_status: rv?.review_status ?? judged?.review_status ?? null,
      score,
      max_points: judged?.max_points ?? sc?.max_points ?? null,
      pass_threshold: judged?.pass_threshold ?? sc?.pass_threshold ?? null,
      judges: (judged?.per_judge ?? []).map((p) => ({ judge_id: p.judge_id, total: p.total })),
      judge_diff: judged?.total_diff ?? null,
      criterion_conflicts: judged?.criterion_conflicts ?? [],
      critical_flags: critical.map((c) => `${c.id} (${c.source})`),
      human_score: rv?.human?.total ?? null,
      human_pass: rv?.human?.pass ?? null,
      elapsed_seconds: r.elapsed_ms === null ? null : round(r.elapsed_ms / 1000, 1),
      input_tokens: cost?.input_tokens ?? null,
      output_tokens: cost?.output_tokens ?? null,
      reasoning_tokens: cost?.reasoning_tokens ?? null,
      cost_usd: costUsd,
      cost_eur: costUsd === null || eurPerUsd === null ? null : round(costUsd * eurPerUsd, 6),
      cost_sources: cost?.cost_sources ?? [],
      open_requests: cost?.open_requests ?? 0,
      reasoning_exhausted: cost?.reasoning_exhausted ?? 0,
      // Überlauf über die Trialhülle trägt seine Zahlen schon im Grund; die nachfolgende Ablehnung wäre doppelt
      limit_detail:
        r.status === "limit_stopped" && cost?.limit_stop && (r.reason ?? "").includes(cost.limit_stop.code) && !(r.reason ?? "").startsWith(OUTPUT_OVERRUN_REASON)
          ? limitStopDetail(cost.limit_stop)
          : null,
      output_over_limit: cost?.output_over_limit ?? 0,
      limit_reached: limitReached,
      evaluated: isEvaluated(r),
      responses_at_cap: cost?.responses_at_cap ?? 0,
      responses_without_content: cost?.responses_without_content ?? 0,
      guard_removed: r.diagnostics?.guard?.removed ?? null,
      guard_left: r.diagnostics?.guard?.left ?? null,
      stage_stop: r.diagnostics?.stage_stop ? `${r.diagnostics.stage_stop.stage_id ?? "unbekannt"} (${r.diagnostics.stage_stop.cause})` : null,
    };
  });

  const areas = AREAS.map(({ id, label }): AreaSummary => {
    const rs = rows.filter((r) => r.area === id);
    const count = (s: TrialStatus) => rs.filter((r) => r.status === s).length;
    const started = rs.filter((r) => r.trial_id !== null);
    const c = started.map((r) => r.cost_eur);
    return {
      area: id,
      label,
      task_ids: [...new Set(rs.map((r) => r.task_id))],
      planned: rs.length,
      started: started.length,
      passed: count("passed"),
      failed: count("failed"),
      pending_review: count("pending_review"),
      aborted: count("limit_stopped"),
      infra_error: count("infra_error"),
      not_run: count("not_run"),
      limit_reached: rs.filter((r) => r.limit_reached).length,
      cost_eur: c.some((v) => v === null) ? null : round(c.reduce<number>((a, b) => a + (b ?? 0), 0), 6),
    };
  });
  return { rows, areas };
}

const SUMMARY_COLUMNS: Array<[string, (r: ResultRow) => unknown]> = [
  ["area", (r) => r.area],
  ["task_id", (r) => r.task_id],
  ["title", (r) => r.title],
  ["attempt", (r) => r.attempt],
  ["trial_id", (r) => r.trial_id],
  ["status", (r) => r.status],
  ["aborted", (r) => r.aborted],
  ["review_status", (r) => r.review_status],
  ["score", (r) => r.score],
  ["max_points", (r) => r.max_points],
  ["pass_threshold", (r) => r.pass_threshold],
  ["judge_a", (r) => r.judges[0]?.total],
  ["judge_b", (r) => r.judges[1]?.total],
  ["judge_diff", (r) => r.judge_diff],
  ["criterion_conflicts", (r) => r.criterion_conflicts.join(" ")],
  ["critical_flags", (r) => r.critical_flags.join("; ")],
  ["human_score", (r) => r.human_score],
  ["human_pass", (r) => r.human_pass],
  ["elapsed_seconds", (r) => r.elapsed_seconds],
  ["input_tokens", (r) => r.input_tokens],
  ["output_tokens", (r) => r.output_tokens],
  ["reasoning_tokens", (r) => r.reasoning_tokens],
  ["cost_usd", (r) => r.cost_usd],
  ["cost_eur", (r) => r.cost_eur],
  ["cost_sources", (r) => r.cost_sources.join(" ")],
  ["open_requests", (r) => r.open_requests],
  ["reasoning_exhausted", (r) => r.reasoning_exhausted],
  ["reason", (r) => r.reason],
  ["limit_detail", (r) => r.limit_detail],
  ["output_over_limit", (r) => r.output_over_limit],
  // v0.3.2: `status` ist das geprüfte Ergebnis, wenn eine menschliche Prüfung vorliegt
  ["status_automatic", (r) => r.status_automatic],
  // v0.4.0: Limit erreicht, Antworten am Höchstwert je Antwort, Schutz der Prüfung
  ["limit_reached", (r) => r.limit_reached],
  ["evaluated", (r) => r.evaluated],
  ["responses_at_cap", (r) => r.responses_at_cap],
  ["responses_without_content", (r) => r.responses_without_content],
  ["guard_removed", (r) => r.guard_removed],
  ["guard_left", (r) => r.guard_left],
  ["stage_stop", (r) => r.stage_stop],
];

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Eine Zeile je Trial; leere Zelle = unbekannt bzw. offen, nie 0. */
export function renderSummaryCsv(ds: ResultDataset): string {
  const lines = [SUMMARY_COLUMNS.map(([k]) => k).join(",")];
  for (const r of ds.rows) lines.push(SUMMARY_COLUMNS.map(([, f]) => csvCell(f(r))).join(","));
  return `${lines.join("\n")}\n`;
}
