import { ABORTED_HEAD, ABORTED_NOTE, abortedRow, abortedStatusText, type AbortedWork, LIMITS_UNKNOWN_SENTENCE } from "./aborted-grades.ts";
import type { ChartDef } from "./charts.ts";
import { deNumber, dePoints } from "./charts.ts";
import { AREAS, type AreaSummary, LIMIT_REACHED_LABEL, type ResultDataset, type ResultRow, STATUS_LABELS } from "./dataset.ts";
import { FONT_FAMILY, type LoadedFont } from "./fonts.ts";
import { renderMarkdown, type ReportData, routeText, type RunManifest, sharedLedgerSentence, type TokenizerManifest } from "./report.ts";
import type { ReviewList } from "./review.ts";
import type { Spread, VerifyTaskRow } from "./verify-summary.ts";

/**
 * Lesbarer Bericht (Konzept 11.1–11.4): Methodikkasten, zwei getrennte Berichtsbereiche ohne Gesamtsieger
 * (Abnahmetest 21), offene Prüffälle, Budgetkasten des Betreibers. HTML ist eigenständig: Inline-CSS, Schrift als
 * data:-URI, Diagramme als Inline-SVG, keine Skripte (Abnahmetest 32, 34). Markdown nutzt relative PNG-Pfade.
 * Alle Zahlen stammen aus dem Berichtsdatensatz und `report.json`.
 */

export const MANDATORY_ROUTE_SENTENCE =
  "Die Ergebnisse beschreiben das Modell über die angegebene API-Route in der angegebenen Testumgebung. Sie sind nicht direkt auf Chatprodukte wie ChatGPT, Copilot oder die Claude-App übertragbar.";

export const SCREEN_SENTENCE =
  "Je Aufgabe gab es einen unabhängigen Versuch. Die Ergebnisse beschreiben diese Fälle; Schwankungen und andere Aufgaben sind damit nur begrenzt erfasst. Ein Screen enthält keinen Profilvergleich.";

export const VERIFY_SENTENCE =
  "Je Aufgabe gab es drei unabhängige Versuche desselben Stands; der Screen zählt als Versuch 1. Drei Versuche zeigen Schwankungen, belegen aber keine allgemeine Zuverlässigkeit und keine statistische Signifikanz. Dieser Bericht beschreibt ein Profil; Profilvergleiche entstehen nur aus Verify-Daten mehrerer vergleichbarer Profile.";

export interface DocumentInput {
  runId: string;
  experimentId: string;
  report: ReportData;
  dataset: ResultDataset;
  review: ReviewList;
  coverage: { planned: number; started: number; completed: number; passed: number };
  stopReason: string | null;
  /** Diagramme mit gerendertem SVG; leer, wenn das Rendern fehlschlug */
  charts: Array<{ def: ChartDef; svg: string }>;
  /** Verify-Übersicht je Aufgabe (v0.3.0); fehlt beim Screen */
  verify?: VerifyTaskRow[];
  /** Nachträglich geprüfter Arbeitsstand abgebrochener Trials (v0.3.4); fehlt ohne `aborted-grades.json` */
  aborted?: AbortedWork;
}

const isVerify = (d: DocumentInput) => d.report.manifest.preset === "verify";
const kind = (d: DocumentInput) => (isVerify(d) ? "Verify-Bericht" : "Screen-Bericht");

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const mdCell = (s: string) => s.replace(/\|/g, "/").replace(/\n/g, " ");

// Geschütztes Leerzeichen zwischen Zahl und Einheit, damit die Einheit in schmalen Tabellenspalten nicht umbricht
const NBSP = "\u00a0";
const eur = (v: number | null, digits = 4) => (v === null ? "unbekannt" : `${deNumber(v, digits)}${NBSP}€`);
const usd = (v: number | null, digits = 4) => (v === null ? "unbekannt" : `${deNumber(v, digits)}${NBSP}USD`);
const minutes = (s: number | null) => (s === null ? "nicht gemessen" : `${deNumber(s / 60, 1)}${NBSP}min`);
const rate = (v: number) => String(v).replace(".", ",");
const pts = (v: number | null) => (v === null ? "offen" : dePoints(v));

function scoreCell(r: ResultRow): string {
  // Automatischer Endwert; der geprüfte Wert steht in der Spalte Prüfstatus
  if (r.score !== null && r.max_points !== null) return `${dePoints(r.score)}/${r.max_points}`;
  if (r.trial_id === null || r.status === "limit_stopped" || r.status === "infra_error" || r.human_decided) return "–";
  return "offen";
}

function judgeCell(r: ResultRow, i: number): string {
  const j = r.judges[i];
  return j ? pts(j.total) : "–";
}

const REVIEW_LABELS: Record<string, string> = { automatic: "automatisch", needs_review: "Prüfung offen", checked: "menschlich geprüft" };

/** Tabellenzeilen je Bereich; dieselben Werte wie in den Diagrammen und in summary.csv */
export const TABLE_HEAD = ["Aufgabe", "Status", "Prüfstatus", "Punkte", "Judge A", "Judge B", "Differenz", "Kritische Flags", "Dauer", "Kosten", "Kostenquelle"];

/** Spaltenköpfe mit den Judge-IDs des Laufs (Einzelurteile sichtbar, Konzept 11.2) */
function tableHead(d: DocumentInput): string[] {
  const j = d.report.manifest.judges?.judges ?? [];
  return TABLE_HEAD.map((h, i) => (i === 4 && j[0] ? `Judge A (${j[0].judge_id})` : i === 5 && j[1] ? `Judge B (${j[1].judge_id})` : h));
}

const rowLabel = (r: ResultRow) => `${r.task_id} · ${r.title}${r.attempt > 1 ? ` (Versuch ${r.attempt})` : ""}`;

export function tableRow(r: ResultRow, aborted?: AbortedWork): string[] {
  const work = r.trial_id ? aborted?.trials.get(r.trial_id) : undefined;
  const workText = work ? abortedStatusText(work) : null;
  return [
    rowLabel(r),
    r.status_label + (r.human_decided ? ` (menschliche Prüfung; automatisch: ${STATUS_LABELS[r.status_automatic]}${r.reason ? `, ${r.reason}` : ""})` : r.reason && r.status !== "passed" ? ` (${r.reason}${r.limit_detail ? `: ${r.limit_detail}` : ""})` : "") + (r.reasoning_exhausted > 0 ? `; ${reasoningExhaustedNote(r.reasoning_exhausted)}` : "") + (r.output_over_limit > 0 ? `; ${outputOverLimitNote(r.output_over_limit)}` : "") + (workText ? `; ${workText}` : "") + limitNotes(r),
    r.review_status ? (REVIEW_LABELS[r.review_status] ?? r.review_status) + (r.human_score !== null ? `: ${dePoints(r.human_score)}, ${r.human_pass ? "bestanden" : "nicht bestanden"}${r.human_decided ? "" : ` (zählt nicht: ${r.status_label})`}` : "") : "–",
    scoreCell(r),
    judgeCell(r, 0),
    judgeCell(r, 1),
    r.judge_diff === null ? "–" : dePoints(r.judge_diff),
    [...r.critical_flags, ...r.criterion_conflicts.map((c) => `criterion_conflict ${c}`)].join("; ") || "–",
    r.trial_id === null ? "nicht ausgeführt" : minutes(r.elapsed_seconds),
    r.trial_id === null ? "–" : r.open_requests > 0 ? "offen" : eur(r.cost_eur),
    r.cost_sources.join(", ") || "–",
  ];
}

/** Vermerke ab v0.4.0: Bewertung am Limit, Antworten am Höchstwert je Antwort, Funde des Arbeitsordner-Schutzes */
function limitNotes(r: ResultRow): string {
  const parts = [
    ...(r.limit_reached && r.evaluated ? [LIMIT_GRADED_NOTE] : []),
    ...(r.responses_at_cap > 0 ? [atCapNote(r.responses_at_cap, r.responses_without_content)] : []),
    ...((r.guard_removed ?? 0) + (r.guard_left ?? 0) > 0 ? [`Schutz der Prüfung: ${guardCount(r.guard_removed ?? 0, r.guard_left ?? 0)}`] : []),
  ];
  return parts.map((p) => `; ${p}`).join("");
}
export const LIMIT_GRADED_NOTE = "Arbeitsstand bewertet, zählt nicht als bestanden";

export function atCapNote(atCap: number, withoutContent: number): string {
  return `${atCap === 1 ? "1 Antwort" : `${atCap} Antworten`} am Höchstwert je Antwort${withoutContent > 0 ? `, davon ${withoutContent} ohne Text und ohne Werkzeugaufruf` : ""}`;
}

const guardCount = (removed: number, left: number) =>
  `${removed === 1 ? "1 Eintrag" : `${removed} Einträge`} aus dem Arbeitsordner entfernt${left > 0 ? `, ${left} nicht entfernbar` : ""}`;

/** Funde des Arbeitsordner-Schutzes über mehrere Versuche (Konzept 6.4) */
export function guardText(rows: ResultRow[]): string {
  const removed = rows.reduce((a, r) => a + (r.guard_removed ?? 0), 0);
  const left = rows.reduce((a, r) => a + (r.guard_left ?? 0), 0);
  return `${guardCount(removed, left)} (${rows.map((r) => r.trial_id).join(", ")})`;
}

/** Ab diesem Alter des Kurses beim Lauf warnt der Bericht (Tage). */
export const FX_MAX_AGE_DAYS = 7;

/** Alter des Kurses beim Lauf in ganzen Tagen; null ohne Kursdatum (`--fx-date`, ab v0.4.0) */
export function fxAgeDays(m: Pick<RunManifest, "fx" | "generated_at">): number | null {
  if (!m.fx.rate_date) return null;
  return Math.floor((Date.parse(m.generated_at.slice(0, 10)) - Date.parse(m.fx.rate_date)) / 86_400_000);
}

/** Methodikzeilen ab v0.4.0 (Konzept 7.2, 6.3, 6.4); fehlen bei Läufen bis v0.3.5, für die sie nicht zutreffen */
function limitMethodItems(d: DocumentInput): MethodItem[] {
  const m = d.report.manifest;
  if (!m.trial_limits) return [];
  const rows = d.dataset.rows;
  const reached = rows.filter((r) => r.limit_reached);
  const atCap = rows.reduce((a, r) => a + r.responses_at_cap, 0);
  const empty = rows.reduce((a, r) => a + r.responses_without_content, 0);
  const guarded = rows.filter((r) => (r.guard_removed ?? 0) + (r.guard_left ?? 0) > 0);
  const exec = m.execution_tasks ?? [];
  return [
    {
      label: "Aufgabenlimits",
      value:
        "Bei den Pi-Aufgaben nennt der Rahmenprompt Modellaufrufe, Input- und Outputtokens, den Höchstwert je Antwort und die Bearbeitungszeit, beim Workflowbau zusätzlich Bauzeit und Zahl der Validierungen; der aktuelle Stand steht am Ende jedes Werkzeugergebnisses. Im festen n8n-Ablauf legt die Suite Zahl und Prompts der Stufen fest. " +
        `Ein Versuch am Aufgabenlimit wird vollständig bewertet und zählt nicht als bestanden („${LIMIT_REACHED_LABEL}“): ${reached.length ? `${reached.length} Versuch(e) (${reached.map((r) => r.trial_id).join(", ")})` : "kein Versuch"}. ` +
        "Ohne Bewertung bleiben ein überschrittener Outputrahmen und ein Stopp an Budget oder Laufzeit des Experiments.",
    },
    { label: "Antworten am Höchstwert", value: atCap ? `${atCapNote(atCap, empty)} (${[...new Set(rows.filter((r) => r.responses_at_cap > 0).map((r) => r.task_id))].join(", ")})` : "keine Kandidatenantwort endete am Höchstwert je Antwort" },
    {
      label: "Schutz der Prüfung",
      value:
        `Vor jedem Prüfer und jedem Ausführungsschritt werden Verweise, die aus dem Arbeitsordner hinausführen, und Sonderdateien entfernt: ${guarded.length ? guardText(guarded) : "keine Funde"}. ` +
        (exec.length ? `Code des Kandidaten lief zur Bewertung in einem eigenen Container ohne Netz und ohne Sollwerte (${exec.join(", ")}).` : "Keine Aufgabe dieses Laufs verlangt einen Ausführungsschritt für Code des Kandidaten."),
    },
    { label: "Temperatur", value: "vom Runner nicht gesetzt: Pi-Aufgaben laufen mit dem Standard der Route; setzt der n8n-Ablauf der Suite eine Temperatur, wird sie unverändert weitergereicht" },
  ];
}

export function reasoningExhaustedNote(n: number): string {
  return n === 1 ? "1 Antwort nur Reasoning, abgeschnitten" : `${n} Antworten nur Reasoning, abgeschnitten`;
}

export function outputOverLimitNote(n: number): string {
  return n === 1 ? "1 Antwort über max_tokens" : `${n} Antworten über max_tokens`;
}

/** Ob die Kandidatenroute max_tokens einhielt und mit welchem Mindest-Output reserviert wurde (v0.1.4) */
export function outputLimitText(overLimit: number, reserve: number | undefined): string {
  const res = reserve && reserve > 0 ? `; Kosten je Request mit mindestens ${reserve.toLocaleString("de-DE")} Token Output reserviert (Profil)` : "";
  if (overLimit === 0) return `in allen Antworten eingehalten${res}`;
  return `${OUTPUT_OVER_LIMIT_WARNING}: ${outputOverLimitNote(overLimit)}${res}; überschreitet ein Trial dadurch seinen Outputrahmen, endet er ohne Bewertung als Abbruch (${OUTPUT_OVERRUN_LABEL})`;
}
export const OUTPUT_OVER_LIMIT_WARNING = "Route hält max_tokens nicht ein";
const OUTPUT_OVERRUN_LABEL = "output_limit";

/** Hinweis im Bericht, wenn die inkrementelle Schätzung entschied (v0.1.3, nur --dev) */
export const ESTIMATE_TEST_MODE = "Prüfmodus, nicht veröffentlichbar";

/** Schätzregel der Kandidaten-Inputtokens vor jedem Request (Konzept 7.4 Punkt 2; Aufschlag ab v0.1.2, Schattenbetrieb v0.1.3, eine Regel ab v0.2.0) */
export function inputEstimateText(t: TokenizerManifest | undefined): string {
  if (!t) return "nicht im Laufdatensatz erfasst";
  const f = t.candidate.factor.toFixed(2).replace(".", ",");
  const offset = t.candidate.offset ?? 0;
  const full = offset > 0
    ? `Referenz × ${f} + ${offset.toLocaleString("de-DE")} Token je Request (Aufschlag${t.estimate_rule ? "" : ", Ergänzung zu Konzept 7.4"})`
    : `Referenz × ${f}`;
  const provisional = t.candidate.provisional ? ", Faktor vorläufig (nicht kalibriert)" : "";
  const stop = "eine Unterschätzung der entscheidenden Schätzung stoppt das Experiment";
  if (t.estimate_rule) {
    const margin = t.continuation_margin ? ` + ${t.continuation_margin.toLocaleString("de-DE")} Token Sicherheitszuschlag` : "";
    return `${t.estimate_rule}: Setzt ein Request die Unterhaltung fort, gilt nativer Input und Output des vorherigen Requests + Referenz der neuen Nachrichten × ${f}${margin}; sonst ${full}${provisional}. Dieselbe Schätzung gilt für Reservierung und Inputgrenze; ${stop}`;
  }
  if (t.estimate_gate === "incremental") {
    return `${ESTIMATE_TEST_MODE}: entscheidend ist die inkrementelle Schätzung (Folge-Request: nativer Input und Output des vorherigen Requests + Referenz der neuen Nachrichten × ${f}; sonst ${full})${provisional}; die volle Schätzung wird nur protokolliert; ${stop}`;
  }
  const shadow = t.incremental_shadow ? "; zusätzlich wird eine inkrementelle Schätzung ohne Einfluss protokolliert (Schattenbetrieb)" : "";
  return `${full}${provisional}${shadow}; ${t.incremental_shadow ? stop : "eine Unterschätzung stoppt das Experiment"}`;
}

/** Wie verbindlich der Reasoning-Deckel war (Befund C.6, 2026-11-25) */
export function reasoningCapText(c: string | undefined): string {
  switch (c) {
    case "budget":
      return "verbindlich als Token-Budget je Request (Anteil laut Suite)";
    case "effort":
      return "Route ohne Token-Budget: Effort-Stufe statt Deckel gesendet, nicht verbindlich";
    case "unknown":
      return "Route meldet keine Reasoning-Steuerung; Deckel als Budget gesendet, Wirkung nicht belegt";
    case "off":
      return "kein Deckel (Thinking off)";
    default:
      return "nicht im Laufdatensatz erfasst";
  }
}

function areaSentence(a: AreaSummary): string {
  const parts = [
    `${a.passed} bestanden`,
    `${a.failed} nicht bestanden`,
    `${a.pending_review} vorläufig (Bestehensentscheidung offen)`,
    ...(a.limit_reached > 0 ? [`${a.limit_reached} ${LIMIT_REACHED_LABEL} (nicht bestanden)`, `${a.aborted - a.limit_reached} abgebrochen`] : [`${a.aborted} abgebrochen`]),
    `${a.infra_error} Infrastrukturfehler`,
    `${a.not_run} nicht ausgeführt`,
  ];
  const final = a.pending_review === 0 ? "" : " Solange Fälle offen sind, gibt es für diesen Bereich keine endgültige Erfolgszahl.";
  return `Geplant ${a.planned}, gestartet ${a.started}: ${parts.join(", ")}.${final} Kandidatenkosten des Bereichs: ${eur(a.cost_eur)}.`;
}

interface MethodItem {
  label: string;
  value: string;
}

function methodItems(d: DocumentInput): MethodItem[] {
  const m = d.report.manifest;
  const prov = m.suite.provenance;
  const suite = `${m.suite.suite_id} ${m.suite.suite_version}, ${prov.mode === "locked" ? `Release ${prov.release}, Commit ${prov.commit}` : "UNVERÖFFENTLICHTER Entwicklungsstand"}, Paket ${m.suite.package_sha256}`;
  const judges = m.judges
    ? `${m.judges.pair_id} ${m.judges.pair_version}: ${m.judges.judges.map((j) => `${j.judge_id} (${j.model})`).join(", ")}; Gewichtung 1:1, Einzelwerte sichtbar, Uneinigkeit und gemeldete kritische Fehler führen zu „Prüfung offen“`
    : m.judges === null
      ? "keine semantische Bewertung in diesem Lauf"
      : "nicht im Laufdatensatz erfasst";
  const open = d.dataset.rows.filter((r) => r.status === "pending_review").length;
  const thinking = m.thinking ? `${m.thinking.mode}${m.thinking.effort ? ` (${m.thinking.effort})` : ""}` : "nicht im Laufdatensatz erfasst";
  const openCost = d.dataset.rows.some((r) => r.open_requests > 0);
  return [
    { label: "Datum", value: m.generated_at },
    { label: "Modus", value: modeText(d) },
    ...(m.verify ? [{ label: "Fortsetzung", value: continuationText(d) }] : []),
    { label: "Experiment / Lauf", value: `${d.experimentId} / ${d.runId}` },
    { label: "Suite", value: suite },
    { label: "Runner", value: `${m.runner_version} (${m.runner_commit})` },
    { label: "Profil", value: `${m.profile_id}, Modell ${m.model}, Zugang OpenRouter${m.route ? `, Route ${routeText(m.route)}` : ""}, Thinking ${thinking}` },
    { label: "Reasoning-Deckel", value: reasoningCapText(m.reasoning_cap?.control) },
    { label: "Inputschätzung", value: inputEstimateText(m.tokenizer) },
    { label: "Outputgrenze max_tokens", value: outputLimitText(d.dataset.rows.reduce((a, r) => a + r.output_over_limit, 0), m.output_reserve_tokens) },
    ...limitMethodItems(d),
    { label: "Bewertung", value: `technische Kriterien deterministisch; semantische Kriterien: ${judges}. Der Mittelwert ist ein Rubrikwert, keine statistisch bestätigte Wahrheit.` },
    { label: "Trials", value: `geplant ${d.coverage.planned}, gestartet ${d.coverage.started}, abgeschlossen bewertet ${d.coverage.completed}, bestanden ${d.coverage.passed}, offene Bestehensurteile ${open}` },
    { label: "Abbruch", value: d.stopReason ?? "kein globaler Abbruch" },
    ...(d.aborted ? [{ label: "Trialgrenzen und Abbrüche", value: abortedMethodText(d.aborted) }] : []),
    { label: "Preise", value: `${m.price.input} / ${m.price.output} USD ${m.price.unit === "per_token" ? "pro Token" : "pro Million Token"} (Quelle: ${m.price.source}, ${m.price.retrieved_at}); Kurs 1 USD = ${rate(m.fx.eur_per_usd)} EUR (${m.fx.source}${m.fx.rate_date ? `, Kurs vom ${m.fx.rate_date}` : ""}); Fehlläufe zählen zu den Kosten${openCost ? "; Abrechnung teilweise offen, Kosten vorläufig" : ""}` },
    { label: "Anbieterangaben", value: "Verarbeitungsregion, Datenaufbewahrung und Trainingsnutzung der Route sind nicht im Laufdatensatz erfasst und werden redaktionell mit Abrufdatum ergänzt." },
  ];
}

function modeText(d: DocumentInput): string {
  const m = d.report.manifest;
  if (m.verify) return `Verify: Runde 1 ist der Screen ${m.verify.screen_run_id}, Runden ${m.verify.rounds.join(" und ")} folgen${m.verify.prior_verify_runs.length ? ` (frühere Verify-Läufe: ${m.verify.prior_verify_runs.join(", ")})` : ""}. ${VERIFY_SENTENCE}`;
  return `${(m.preset ?? "screen") === "screen" ? "Screen" : m.preset}. ${SCREEN_SENTENCE}`;
}

/** Startregel, Runnerstände und Kostenaufteilung der Fortsetzung (Konzept 7.4, Abnahmetest 31) */
function continuationText(d: DocumentInput): string {
  const v = d.report.manifest.verify!;
  const f = v.forecast;
  const screenCost = d.dataset.rows.filter((r) => r.trial_id?.startsWith(`${v.screen_run_id}-`));
  const rest = d.dataset.rows.filter((r) => r.trial_id && !r.trial_id.startsWith(`${v.screen_run_id}-`));
  const sum = (rs: typeof screenCost) => (rs.some((r) => r.cost_eur === null || r.open_requests > 0) ? null : rs.reduce((a, r) => a + (r.cost_eur ?? 0), 0));
  const parts = [
    `Start nach Konzept 7.4: Screen-Kandidatenkosten ${eur(f.c_screen_eur)}, Prognose der ${f.trials_left} fehlenden Trials ${eur(f.candidate_remaining_plan_eur)} (Faktor ${rate(f.safety_factor)}), Kandidatenprognose gesamt ${eur(f.candidate_plan_total_eur)}, Judges ${eur(f.judge_plan_total_eur)}, gesamt ${eur(f.total_plan_eur)}; Prognose ist keine Vollständigkeitsgarantie`,
    `aktive Zeit vor dem Start ${deNumber(f.active_minutes_used, 0)}${NBSP}min, verbleibend ${deNumber(f.active_minutes_left, 0)}${NBSP}min`,
    `Screen mit Runner ${v.screen_runner_version} (${v.screen_runner_commit})`,
    `Kandidatenkosten Screen ${eur(sum(screenCost))}, Fortsetzung ${eur(sum(rest))}; jeder Betrag ist genau einmal gezählt`,
    `gemeinsames Kostenbuch ${v.ledger_path}${v.ledger_backup ? `, Sicherung ${v.ledger_backup}` : ""}`,
    ...v.condition_warnings,
  ];
  return parts.join("; ");
}

function spreadText(s: Spread | null, fmt: (v: number) => string): string {
  if (!s) return "unbekannt";
  return s.n === 1 ? fmt(s.median) : `${fmt(s.median)} (${fmt(s.min)} bis ${fmt(s.max)})`;
}

export const VERIFY_HEAD = ["Aufgabe", "bestanden", "Versuche", "Punkte Median (Spanne)", "Dauer Median (Spanne)", "Kosten Median (Spanne)", "Tokens Median (Spanne)", "Kosten je Erfolg", "Tokens je Erfolg"];

export function verifyRow(r: VerifyTaskRow): string[] {
  const perSuccess = (v: number | null, fmt: (x: number) => string) =>
    r.pending_review > 0 ? "offen (Urteil ausstehend)" : r.passed === 0 ? "kein Erfolg" : v === null ? "unbekannt" : `${fmt(v)}${r.passed === 1 ? " (ein Erfolg, kein Medianvergleich)" : ""}`;
  return [
    `${r.task_id} · ${r.title}`,
    `${r.passed} von ${r.attempts}${r.pending_review ? `, ${r.pending_review} offen` : ""}${r.limit_reached ? `, ${r.limit_reached} am Limit` : ""}`,
    r.statuses.map((s, i) => `${i + 1}: ${s}`).join(", "),
    r.score === null ? "–" : spreadText(r.score, (v) => dePoints(v)) + (r.score_known_attempts < r.started ? ` (${r.score_known_attempts} von ${r.started} Versuchen mit Endwert)` : ""),
    spreadText(r.elapsed_seconds, (v) => minutes(v)),
    (r.cost_settled_attempts < r.started ? `vorläufig: ${r.cost_settled_attempts} von ${r.started} Versuchen abgerechnet` : spreadText(r.cost_eur, (v) => eur(v))) + (r.key_residual ? " (teils Key-Restverbrauch)" : ""),
    r.tokens_known_attempts < r.started ? `unbekannt: ${r.tokens_known_attempts} von ${r.started} Versuchen bekannt` : spreadText(r.tokens, (v) => deNumber(v, 0)),
    perSuccess(r.cost_per_success_eur, (v) => eur(v)),
    perSuccess(r.tokens_per_success, (v) => deNumber(v, 0)),
  ];
}

const VERIFY_NOTE =
  "Median und Spanne über alle gestarteten Versuche; abgebrochene Versuche zählen bei Zeit und Kosten mit. Kosten und Tokens je Erfolg teilen den Aufwand aller Versuche durch die Erfolge. Keine P95 und keine Zuverlässigkeitsaussage aus drei Versuchen. Sind Kosten oder Tokens eines Versuchs offen, steht kein Median. „abgebrochen (Budget)“: Der Trial endete an der Budgetgrenze des Experiments; das sagt nichts über das Modell. Punkte: Median und Spanne über die Versuche mit Endwert; dazu gehören bewertete Versuche am Aufgabenlimit („Limit erreicht“), die nicht als bestanden zählen.";

function budgetRows(r: ReportData): string[][] {
  const b = r.budget;
  const rows = b.roles.map((x) => [x.role, usd(x.limit_usd), usd(x.settled_usd), usd(x.open_usd), usd(x.remaining_usd)]);
  rows.push(["gesamt", usd(b.total.limit_usd), usd(b.total.settled_usd), usd(b.total.open_usd), usd(b.total.remaining_usd)]);
  return rows;
}
const BUDGET_HEAD = ["Teilbudget", "Grenze", "abgerechnet", "offen/reserviert", "verbleibend"];

function budgetSentence(r: ReportData): string {
  const b = r.budget;
  return `Abgerechnet ${eur(b.total.settled_eur)}, offen ${eur(b.total.open_eur)} (Kurs 1 USD = ${rate(b.eur_per_usd)} EUR). Stoppgrund: ${b.stop_reason ?? "keiner"}.`;
}

/** Alle Abbrüche des Berichts in Tabellenreihenfolge, auch solche ohne nachträgliche Prüfung */
function abortedRows(d: DocumentInput): string[][] {
  return d.dataset.rows.filter((r) => r.aborted && r.trial_id !== null).map((r) => abortedRow(rowLabel(r), r.reason, d.aborted!.trials.get(r.trial_id!)));
}

function abortedMethodText(a: AbortedWork): string {
  const runs = a.sources.map((s) => `${s.run_id} am ${s.created_at} mit Runner ${s.runner.version} (${s.runner.commit})`);
  return `${LIMITS_UNKNOWN_SENTENCE} Arbeitsstand abgebrochener Versuche nachträglich technisch geprüft, ohne Modellaufruf: ${runs.join("; ")}`;
}

function reviewRows(list: ReviewList): string[][] {
  return list.items
    .filter((i) => list.must_review.includes(i.trial_id))
    .map((i) => [i.trial_id, i.task_id, i.review_status ? (REVIEW_LABELS[i.review_status] ?? i.review_status) : "–", i.reasons.join("; ") || (i.borderline ? "Grenzfall" : "–")]);
}
const REVIEW_HEAD = ["Trial", "Aufgabe", "Prüfstatus", "Gründe"];

/** Geprüfte Fälle mit Herkunft (Konzept 6.2): automatisches und geprüftes Ergebnis nebeneinander (v0.3.2) */
function checkedRows(list: ReviewList): string[][] {
  return list.items
    .filter((i) => i.human)
    .map((i) => {
      const h = i.human!;
      const reasons = [...i.reasons, ...(i.borderline ? ["Grenzfall"] : [])].join("; ") || "–";
      return [i.trial_id, i.task_id, `${STATUS_LABELS[i.status]}, ${pts(i.total)}`, reasons, `${h.pass ? "bestanden" : "nicht bestanden"}, ${dePoints(h.total)}`, `${h.reviewer}, ${h.reviewed_at}`, h.note ?? "–"];
    });
}
const CHECKED_HEAD = ["Trial", "Aufgabe", "Automatisch", "Anlass", "Menschliche Prüfung", "Geprüft von, am", "Anmerkung"];
const CHECKED_NOTE = "Das Ergebnis der menschlichen Prüfung gilt für alle Zählungen dieses Berichts. Judgewerte und results.json bleiben unverändert.";

// ---------- HTML ----------

function htmlTable(head: string[], rows: string[][], caption?: string): string {
  const cap = caption ? `<caption>${esc(caption)}</caption>` : "";
  const th = head.map((h) => `<th scope="col">${esc(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c, i) => (i === 0 ? `<th scope="row">${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join("")}</tr>`).join("\n");
  return `<div class="table-wrap"><table>${cap}<thead><tr>${th}</tr></thead><tbody>\n${body}\n</tbody></table></div>`;
}

function fontFaces(fonts: LoadedFont[]): string {
  return fonts.map((f) => `@font-face{font-family:"${FONT_FAMILY}";font-style:normal;font-weight:${f.weight};src:url(data:font/ttf;base64,${f.data.toString("base64")}) format("truetype")}`).join("\n");
}

const CSS = `
:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:#ffffff;color:#1a1a1a;font-family:"${FONT_FAMILY}",Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5}
main{max-width:1040px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:28px;line-height:1.2;margin:0 0 8px;font-weight:600}
h2{font-size:22px;margin:40px 0 12px;padding-top:12px;border-top:2px solid #1a1a1a;font-weight:600}
h3{font-size:17px;margin:24px 0 8px;font-weight:600}
p{margin:8px 0}
.lead{color:#444444}
.box{border:1px solid #c8c8c8;background:#f7f7f7;padding:12px 16px;margin:16px 0}
dl{display:grid;grid-template-columns:minmax(120px,180px) 1fr;gap:4px 16px;margin:0}
dt{font-weight:600}
dd{margin:0;overflow-wrap:anywhere}
.mandatory{font-weight:600}
figure{margin:20px 0}
figure svg{display:block;max-width:100%;height:auto}
figcaption{color:#444444;font-size:14px;margin-top:4px}
.table-wrap{overflow-x:auto;margin:12px 0}
table{border-collapse:collapse;font-size:14px;min-width:100%}
caption{text-align:left;font-weight:600;padding:4px 0}
th,td{border:1px solid #c8c8c8;padding:4px 8px;text-align:left;vertical-align:top}
thead th{background:#ececec}
tbody th{font-weight:400}
footer{margin-top:40px;color:#444444;font-size:14px}
@media (max-width:600px){dl{grid-template-columns:1fr}dt{margin-top:6px}}
`;

export function renderHtml(d: DocumentInput, fonts: LoadedFont[]): string {
  const out: string[] = [];
  out.push("<!doctype html>", '<html lang="de">', "<head>", '<meta charset="utf-8">', '<meta name="viewport" content="width=device-width, initial-scale=1">');
  out.push(`<title>${kind(d)} ${esc(d.report.manifest.profile_id)} – ${esc(d.runId)}</title>`);
  out.push(`<style>\n${fontFaces(fonts)}\n${CSS}</style>`, "</head>", "<body>", "<main>");
  out.push(`<h1>T01 Praxis-Eval – ${kind(d)}</h1>`);
  out.push(`<p class="lead">Profil ${esc(d.report.manifest.profile_id)} (${esc(d.report.manifest.model)}). Zwei getrennte Berichtsbereiche; es gibt keinen Gesamtwert über alle Aufgaben.</p>`);

  out.push('<section aria-labelledby="methodik"><h2 id="methodik">Methodik und Stand</h2><div class="box"><dl>');
  for (const it of methodItems(d)) out.push(`<dt>${esc(it.label)}</dt><dd>${esc(it.value)}</dd>`);
  out.push(`</dl><p class="mandatory">${esc(MANDATORY_ROUTE_SENTENCE)}</p></div></section>`);
  if (d.verify?.length) {
    out.push('<section aria-labelledby="verify"><h2 id="verify">Verify je Aufgabe</h2>');
    out.push(`<p>${esc(VERIFY_NOTE)}</p>`);
    out.push(htmlTable(VERIFY_HEAD, d.verify.map(verifyRow), "Verify je Aufgabe"));
    out.push("</section>");
  }

  for (const { id } of AREAS) {
    const a = d.dataset.areas.find((x) => x.area === id)!;
    if (!a.planned) continue;
    out.push(`<section id="bereich-${id}" aria-labelledby="h-${id}"><h2 id="h-${id}">${esc(a.label)} (${esc(a.task_ids.join(", "))})</h2>`);
    out.push(`<p>${esc(areaSentence(a))}</p>`);
    for (const c of d.charts.filter((x) => x.def.area === id)) {
      out.push(`<figure>${c.svg.trim()}<figcaption>${esc(c.def.description)} Werte in der Tabelle „${esc(a.label)}“.</figcaption></figure>`);
    }
    out.push(htmlTable(tableHead(d), d.dataset.rows.filter((r) => r.area === id).map((r) => tableRow(r, d.aborted)), a.label));
    out.push("</section>");
  }

  const stopped = d.aborted ? abortedRows(d) : [];
  if (stopped.length) {
    out.push('<section aria-labelledby="abbruch"><h2 id="abbruch">Arbeitsstand bei Abbruch</h2>');
    out.push(`<p>${esc(ABORTED_NOTE)}</p>`, htmlTable(ABORTED_HEAD, stopped), "</section>");
  }

  const rr = reviewRows(d.review);
  out.push('<section aria-labelledby="pruefung"><h2 id="pruefung">Offene Prüffälle</h2>');
  out.push(rr.length ? htmlTable(REVIEW_HEAD, rr) : "<p>Keine offenen Prüffälle.</p>");
  const checked = checkedRows(d.review);
  if (checked.length) out.push("<h3>Menschlich geprüfte Fälle</h3>", `<p>${esc(CHECKED_NOTE)}</p>`, htmlTable(CHECKED_HEAD, checked));
  out.push("</section>");

  out.push('<section aria-labelledby="budget"><h2 id="budget">Budget (Betreiber)</h2>');
  out.push(htmlTable(BUDGET_HEAD, budgetRows(d.report)));
  out.push(`<p>${esc(budgetSentence(d.report))}</p>`);
  if (d.report.budget.excluded_runs?.length) out.push(`<p>${esc(sharedLedgerSentence(d.report.budget.excluded_runs))}</p>`);
  out.push("</section>");

  out.push(`<footer>Erzeugt ohne Modellaufruf aus <code>results.json</code> und <code>ledger.sqlite</code>. Maßgeblich sind <code>summary.csv</code>, <code>report.json</code> und <code>chart-specs/</code>. Schrift: ${esc(FONT_FAMILY)} (SIL OFL 1.1).</footer>`);
  out.push("</main>", "</body>", "</html>", "");
  return out.join("\n");
}

// ---------- Markdown ----------

function mdTable(head: string[], rows: string[][]): string[] {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`)];
}

export function renderFullMarkdown(d: DocumentInput): string {
  const out: string[] = [];
  out.push(`# T01 Praxis-Eval – ${kind(d)} ${d.runId}`, "");
  out.push(`Profil ${d.report.manifest.profile_id} (${d.report.manifest.model}). Zwei getrennte Berichtsbereiche; es gibt keinen Gesamtwert über alle Aufgaben.`, "");
  out.push("## Methodik und Stand", "");
  for (const it of methodItems(d)) out.push(`- **${it.label}:** ${it.value}`);
  out.push("", `**${MANDATORY_ROUTE_SENTENCE}**`, "");
  if (d.verify?.length) out.push("## Verify je Aufgabe", "", VERIFY_NOTE, "", ...mdTable(VERIFY_HEAD, d.verify.map(verifyRow)), "");

  for (const { id } of AREAS) {
    const a = d.dataset.areas.find((x) => x.area === id)!;
    if (!a.planned) continue;
    out.push(`## ${a.label} (${a.task_ids.join(", ")})`, "", areaSentence(a), "");
    for (const c of d.charts.filter((x) => x.def.area === id)) out.push(`![${c.def.title}](charts/${c.def.name}.png)`, "");
    out.push(...mdTable(tableHead(d), d.dataset.rows.filter((r) => r.area === id).map((r) => tableRow(r, d.aborted))), "");
  }

  const stopped = d.aborted ? abortedRows(d) : [];
  if (stopped.length) out.push("## Arbeitsstand bei Abbruch", "", ABORTED_NOTE, "", ...mdTable(ABORTED_HEAD, stopped), "");

  out.push("## Offene Prüffälle", "");
  const rr = reviewRows(d.review);
  out.push(...(rr.length ? mdTable(REVIEW_HEAD, rr) : ["Keine offenen Prüffälle."]), "");
  const checked = checkedRows(d.review);
  if (checked.length) out.push("### Menschlich geprüfte Fälle", "", CHECKED_NOTE, "", ...mdTable(CHECKED_HEAD, checked), "");

  // Kostenbericht des Betreibers (Budget, Kostenbuch je Trial) eine Ebene tiefer
  const cost = renderMarkdown(d.report)
    .split("\n")
    .map((l) => (l.startsWith("## ") ? `### ${l.slice(3)}` : l.startsWith("# ") ? `## Betreiberteil: ${l.slice(2)}` : l))
    .join("\n");
  out.push(cost.trimEnd(), "");
  return `${out.join("\n")}\n`;
}

