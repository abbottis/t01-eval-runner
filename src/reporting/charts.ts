import { Resvg } from "@resvg/resvg-js";
import * as vega from "vega";
import * as vl from "vega-lite";
import type { TopLevelSpec } from "vega-lite";
import type { TrialStatus } from "../../contracts/index.ts";
import { type Area, AREAS, type ResultDataset, type ResultRow, STATUS_LABELS } from "./dataset.ts";
import { type GlyphWidths, parseGlyphWidths, textWidth } from "./font-metrics.ts";
import { FONT_FAMILY, FONT_STACK, type LoadedFont } from "./fonts.ts";
import { buildVerifySummary, isBudgetStop, type Spread, type VerifyTaskRow } from "./verify-summary.ts";

/**
 * Feste Diagramme (Konzept 11.3, 11.4): Vega-Lite-Spezifikationen aus dem Berichtsdatensatz, gerendert in Node.
 * Je Berichtsbereich Ergebnisübersicht, Dauer und Kosten; nur Screen mit einem Profil (kein Profilvergleich).
 * Fehlende Werte erscheinen als Text, nie als Marke bei 0 (Abnahmetest 23). Keine Zeitstempel in den Spezifikationen,
 * damit gleiche Daten gleiche Spezifikationen und SVGs ergeben (Abnahmetest 35).
 * Mehrere Versuche je Aufgabe (Verify, v0.3.3): ein Punkt je Versuch plus Median und Spanne aus derselben Berechnung
 * wie die Tabelle „Verify je Aufgabe“; Versuche werden nie summiert.
 */

export const CHART_WIDTH = 560;
const ROW_STEP = 34;
/** Bei mehreren Versuchen: Zellbreite der Ergebnisübersicht, Breite der Messdiagramme, Höhe einer Zeile je Versuch */
export const ATTEMPT_CELL_WIDTH = 132;
const MULTI_PLOT_WIDTH = 340;
const ATTEMPT_LINE = 18;
const VEGA_LITE_SCHEMA = "https://vega.github.io/schema/vega-lite/v6.json";

/** Statusfarben; der Status steht zusätzlich immer als Text bzw. Zeichen im Diagramm (Konzept 11.3) */
export const STATUS_COLORS: Record<TrialStatus, { fill: string; text: string }> = {
  passed: { fill: "#1b7837", text: "#ffffff" },
  failed: { fill: "#b2182b", text: "#ffffff" },
  pending_review: { fill: "#f2c14e", text: "#1a1a1a" },
  limit_stopped: { fill: "#7a5c2e", text: "#ffffff" },
  infra_error: { fill: "#4d5b6a", text: "#ffffff" },
  not_run: { fill: "#d9d9d9", text: "#1a1a1a" },
};
const STATUS_ORDER = Object.keys(STATUS_COLORS) as TrialStatus[];

export type ChartKind = "ergebnis" | "dauer" | "kosten";

export interface ChartDef {
  /** Dateiname ohne Endung, z. B. `ergebnis-knowledge_work` */
  name: string;
  kind: ChartKind;
  area: Area;
  title: string;
  description: string;
  spec: TopLevelSpec;
}

/** Deutsche Zahl mit fester Nachkommazahl, unabhängig von der Umgebung (kein Intl, damit identisch auf jedem System) */
export function deNumber(v: number, digits: number): string {
  const [int, frac] = Math.abs(v).toFixed(digits).split(".");
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${v < 0 ? "−" : ""}${grouped}${frac ? `,${frac}` : ""}`;
}

/** Punktwert ohne künstliche Nachkommastellen: 17 → „17“, 17.5 → „17,5“ */
export const dePoints = (v: number) => (Number.isInteger(v) ? String(v) : deNumber(v, 1));

const taskLabel = (r: ResultRow) => `${r.task_id} · ${r.title}`;

function baseConfig(): Record<string, unknown> {
  return {
    font: FONT_STACK,
    background: "#ffffff",
    view: { stroke: null },
    axis: { labelFontSize: 12, titleFontSize: 12, titleFontWeight: 600, labelColor: "#1a1a1a", titleColor: "#1a1a1a", gridColor: "#e3e3e3", domainColor: "#8a8a8a", tickColor: "#8a8a8a" },
    title: { fontSize: 15, fontWeight: 600, subtitleFontSize: 12, subtitleColor: "#444444", anchor: "start", color: "#1a1a1a", offset: 12 },
    text: { font: FONT_STACK },
    locale: { number: { decimal: ",", thousands: ".", grouping: [3], currency: ["", " €"] } },
  };
}

function scoreText(r: ResultRow): string {
  if (r.human_decided && r.human_score !== null && r.max_points !== null) return `${dePoints(r.human_score)}/${r.max_points}*`;
  if (r.score !== null && r.max_points !== null) return `${dePoints(r.score)}/${r.max_points}`;
  if (r.status === "pending_review") return "Punkte offen";
  return "";
}

function scoreDescription(r: ResultRow): string {
  if (r.human_decided && r.human_score !== null && r.max_points !== null) return ` ${dePoints(r.human_score)} von ${r.max_points} (menschlich geprüft)`;
  return r.score !== null && r.max_points !== null ? ` ${dePoints(r.score)} von ${r.max_points}` : "";
}

const hasAttempts = (rows: ResultRow[]) => rows.some((r) => r.attempt > 1);

/** Ergebnisübersicht mit mehreren Versuchen: Status und Punkte in zwei Zeilen, damit der Text in die Zelle passt */
function multiMatrixSpec(rows: ResultRow[], areaLabel: string): ChartDef["spec"] {
  const attempts = [...new Set(rows.map((r) => r.attempt))].sort((a, b) => a - b).map((a) => `Versuch ${a}`);
  const values = rows.map((r) => ({
    task: taskLabel(r),
    attempt: `Versuch ${r.attempt}`,
    status: r.status,
    label: r.status_label,
    detail: isBudgetStop(r) ? "Budgetgrenze" : scoreText(r),
    text_color: STATUS_COLORS[r.status].text,
  }));
  const text = (field: "label" | "detail", filter: string, dy: number, bold: boolean) => ({
    transform: [{ filter }],
    mark: { type: "text", fontSize: bold ? 13 : 12, fontWeight: bold ? 600 : 400, dy },
    encoding: { text: { field, type: "nominal" }, color: { field: "text_color", type: "nominal", scale: null } },
  });
  return {
    $schema: VEGA_LITE_SCHEMA,
    title: {
      text: `Ergebnisübersicht – ${areaLabel}`,
      subtitle: ["Status je Aufgabe und Versuch; Punkte als Endwert (technisch plus 1:1-Mittelwert der Judges)", ...(rows.some((r) => r.human_decided) ? ["* menschlich geprüft"] : [])],
    },
    width: ATTEMPT_CELL_WIDTH * attempts.length,
    height: { step: 48 },
    padding: 16,
    data: { values },
    encoding: {
      y: { field: "task", type: "nominal", sort: null, title: null, scale: { domain: [...new Set(values.map((v) => v.task))] }, axis: { labelLimit: 250, ticks: false, domain: false, labelPadding: 8 } },
      x: { field: "attempt", type: "nominal", sort: null, title: null, scale: { domain: attempts }, axis: { orient: "top", ticks: false, domain: false, labelAngle: 0 } },
    },
    layer: [
      {
        mark: { type: "rect", stroke: "#ffffff", strokeWidth: 3 },
        encoding: { color: { field: "status", type: "nominal", scale: { domain: STATUS_ORDER, range: STATUS_ORDER.map((s) => STATUS_COLORS[s].fill) }, legend: null } },
      },
      text("label", "datum.detail === ''", 0, true),
      text("label", "datum.detail !== ''", -8, true),
      text("detail", "datum.detail !== ''", 9, false),
    ],
    config: baseConfig(),
  } as ChartDef["spec"];
}

function matrixSpec(rows: ResultRow[], areaLabel: string): ChartDef["spec"] {
  if (hasAttempts(rows)) return multiMatrixSpec(rows, areaLabel);
  const values = rows.map((r) => {
    const pts = scoreText(r);
    return {
      task: taskLabel(r),
      attempt: `Versuch ${r.attempt}`,
      status: r.status,
      label: pts ? `${r.status_label} · ${pts}` : r.status_label,
      text_color: STATUS_COLORS[r.status].text,
    };
  });
  return {
    $schema: VEGA_LITE_SCHEMA,
    title: { text: `Ergebnisübersicht – ${areaLabel}`, subtitle: `Status je Aufgabe und Versuch; Punkte als Endwert (technisch plus 1:1-Mittelwert der Judges)${rows.some((r) => r.human_decided) ? "; * menschlich geprüft" : ""}` },
    width: CHART_WIDTH - 260,
    height: { step: ROW_STEP + 6 },
    padding: 16,
    data: { values },
    encoding: {
      y: { field: "task", type: "nominal", sort: null, title: null, scale: { domain: [...new Set(values.map((v) => v.task))] }, axis: { labelLimit: 250, ticks: false, domain: false, labelPadding: 8 } },
      x: { field: "attempt", type: "nominal", sort: null, title: null, axis: { orient: "top", ticks: false, domain: false, labelAngle: 0 } },
    },
    layer: [
      {
        mark: { type: "rect", stroke: "#ffffff", strokeWidth: 3 },
        encoding: { color: { field: "status", type: "nominal", scale: { domain: STATUS_ORDER, range: STATUS_ORDER.map((s) => STATUS_COLORS[s].fill) }, legend: null } },
      },
      {
        mark: { type: "text", fontSize: 13, fontWeight: 600 },
        encoding: { text: { field: "label", type: "nominal" }, color: { field: "text_color", type: "nominal", scale: null } },
      },
    ],
    config: baseConfig(),
  } as ChartDef["spec"];
}

/**
 * Messgröße bei mehreren Versuchen (Konzept 11.3): je Aufgabe eine Zeile pro Versuch mit Punkt und Wert, darunter Median
 * und Spanne als Text, der Median zusätzlich als senkrechter Strich. Ohne Median (offene Kosten) entfällt der Strich.
 */
function multiMeasureSpec(o: {
  rows: ResultRow[];
  title: string;
  subtitle: string[];
  axisTitle: string;
  value: (r: ResultRow) => number | null;
  valueText: (v: number) => string;
  missingText: (r: ResultRow) => string;
  /** Median je Aufgabe in der Einheit der Achse und Textzeile dazu */
  median: (r: VerifyTaskRow) => number | null;
  summaryText: (r: VerifyTaskRow) => string;
  summary: VerifyTaskRow[];
}): ChartDef["spec"] {
  const attempts = [...new Set(o.rows.map((r) => r.attempt))].sort((a, b) => a - b);
  const slots = [...attempts.map((a) => `Versuch ${a}`), "Median"];
  const values = o.rows.map((r) => {
    const v = o.value(r);
    const status = isBudgetStop(r) ? `${r.status_label} (Budget)` : r.status_label;
    return {
      kind: "versuch",
      task: taskLabel(r),
      attempt: `Versuch ${r.attempt}`,
      status: r.status,
      shape: r.aborted ? "triangle-up" : r.status === "infra_error" ? "square" : "circle",
      value: v,
      label: `${r.attempt}: ${v === null ? o.missingText(r) : `${o.valueText(v)}${r.status === "passed" ? "" : ` · ${status}`}`}${r.human_decided ? "*" : ""}`,
    };
  });
  const tasks = [...new Set(values.map((v) => v.task))];
  const summaries = o.summary.map((s) => ({ kind: "median", task: `${s.task_id} · ${s.title}`, attempt: "Median", value: o.median(s), label: o.summaryText(s) }));
  const y = { field: "task", type: "nominal", sort: null, title: null, scale: { domain: tasks, paddingInner: 0.12, paddingOuter: 0.06 }, axis: { labelLimit: 250, labelPadding: 8 } };
  const yOffset = { field: "attempt", type: "nominal", sort: null, scale: { domain: slots } };
  const x = { field: "value", type: "quantitative", title: o.axisTitle, scale: { zero: true, nice: true }, axis: { tickCount: 5, labelFlush: false } };
  const valueLabel = (halo: boolean) => ({
    transform: [{ filter: "datum.kind === 'versuch' && datum.value !== null" }],
    // Weißer Rand, damit Gitterlinien und Medianstrich die Beschriftung nicht kreuzen
    mark: { type: "text", align: "left", dx: 9, fontSize: 12, color: "#1a1a1a", ...(halo ? { stroke: "#ffffff", strokeWidth: 4, color: "#ffffff" } : {}) },
    encoding: { x: { field: "value", type: "quantitative" }, yOffset, text: { field: "label", type: "nominal" } },
  });
  return {
    $schema: VEGA_LITE_SCHEMA,
    title: { text: o.title, subtitle: [...o.subtitle, ...(o.rows.some((r) => r.human_decided) ? ["* menschlich geprüft"] : [])] },
    width: MULTI_PLOT_WIDTH,
    // Schritt je Aufgabe; Vega-Lite teilt ihn über yOffset auf die Versuche und die Medianzeile auf
    height: { step: ATTEMPT_LINE * slots.length + 8, for: "position" },
    padding: 16,
    data: { values: [...values, ...summaries] },
    encoding: { y },
    layer: [
      {
        name: "median",
        transform: [{ filter: "datum.kind === 'median' && datum.value !== null" }],
        mark: { type: "rule", color: "#1a1a1a", strokeWidth: 1.5, strokeDash: [4, 3] },
        encoding: { x, y: { ...y, bandPosition: 0 }, y2: { field: "task", bandPosition: attempts.length / slots.length } },
      },
      { ...valueLabel(true), name: "werte_text_rand" },
      {
        name: "werte",
        transform: [{ filter: "datum.kind === 'versuch' && datum.value !== null" }],
        mark: { type: "point", filled: true, opacity: 1, size: 90, strokeWidth: 1, stroke: "#1a1a1a" },
        encoding: {
          x,
          yOffset,
          shape: { field: "shape", type: "nominal", scale: null },
          color: { field: "status", type: "nominal", scale: { domain: STATUS_ORDER, range: STATUS_ORDER.map((s) => STATUS_COLORS[s].fill) }, legend: null },
        },
      },
      { ...valueLabel(false), name: "werte_text" },
      {
        name: "fehlend_text",
        transform: [{ filter: "datum.kind === 'versuch' && datum.value === null" }],
        mark: { type: "text", align: "left", x: 4, fontSize: 12, fontStyle: "italic", color: "#444444" },
        encoding: { yOffset, text: { field: "label", type: "nominal" } },
      },
      {
        name: "median_text",
        transform: [{ filter: "datum.kind === 'median'" }],
        mark: { type: "text", align: "left", x: 4, fontSize: 12, fontWeight: 600, color: "#1a1a1a" },
        encoding: { yOffset, text: { field: "label", type: "nominal" } },
      },
    ],
    config: baseConfig(),
  } as ChartDef["spec"];
}

/** „Median 1,0 min (0,7 bis 1,2 min)“ */
function spreadLabel(s: Spread, fmt: (v: number) => string): string {
  return s.n === 1 ? fmt(s.median) : `Median ${fmt(s.median)} (${fmt(s.min)} bis ${fmt(s.max)})`;
}

function costSummaryLabel(r: VerifyTaskRow, fmt: (v: number) => string): string {
  const median = r.cost_settled_attempts < r.started ? `Median offen: ${r.cost_settled_attempts} von ${r.started} Versuchen abgerechnet` : r.cost_eur ? spreadLabel(r.cost_eur, fmt) : "Median unbekannt";
  const success = r.pending_review > 0 ? "Kosten je Erfolg offen" : r.passed === 0 ? "kein Erfolg" : r.cost_per_success_eur === null ? "Kosten je Erfolg offen" : `je Erfolg ${fmt(r.cost_per_success_eur)}${r.passed === 1 ? " (ein Erfolg)" : ""}`;
  return `${median}; ${success}`;
}

/**
 * Punkt- bzw. Balkendiagramm über eine Messgröße je Aufgabe. Zeilen ohne Wert bekommen nur einen Text an der Nulllinie,
 * keine Marke; Abbrüche haben ein eigenes Zeichen und die Beschriftung „abgebrochen“ (Abnahmetest 19).
 */
function measureSpec(o: {
  rows: ResultRow[];
  title: string;
  subtitle: string;
  axisTitle: string;
  value: (r: ResultRow) => number | null;
  valueText: (v: number) => string;
  missingText: (r: ResultRow) => string;
  mark: "point" | "bar";
}): ChartDef["spec"] {
  const values = o.rows.map((r) => {
    const v = o.value(r);
    const extra = r.status === "passed" ? "" : ` · ${r.status_label}`;
    return {
      task: taskLabel(r),
      attempt: r.attempt,
      status: r.status,
      // Zeichen statt nur Farbe: Kreis abgeschlossen, Dreieck abgebrochen, Quadrat Infrastrukturfehler
      shape: r.aborted ? "triangle-up" : r.status === "infra_error" ? "square" : "circle",
      value: v,
      label: v === null ? o.missingText(r) : `${o.valueText(v)}${extra}`,
    };
  });
  // Feste Reihenfolge wie im Manifest; ohne festen Wertebereich sortierte Vega Zeilen mit Wert vor Zeilen ohne Wert
  const y = { field: "task", type: "nominal", sort: null, title: null, scale: { domain: [...new Set(values.map((v) => v.task))] }, axis: { labelLimit: 250, labelPadding: 8 } };
  const x = { field: "value", type: "quantitative", title: o.axisTitle, scale: { zero: true, nice: true }, axis: { tickCount: 6 } };
  const markLayer =
    o.mark === "bar"
      ? { mark: { type: "bar", height: { band: 0.55 } }, encoding: { x, color: { field: "status", type: "nominal", scale: { domain: STATUS_ORDER, range: STATUS_ORDER.map((s) => STATUS_COLORS[s].fill) }, legend: null } } }
      : {
          mark: { type: "point", filled: true, size: 110, strokeWidth: 1, stroke: "#1a1a1a" },
          encoding: {
            x,
            shape: { field: "shape", type: "nominal", scale: null },
            color: { field: "status", type: "nominal", scale: { domain: STATUS_ORDER, range: STATUS_ORDER.map((s) => STATUS_COLORS[s].fill) }, legend: null },
          },
        };
  return {
    $schema: VEGA_LITE_SCHEMA,
    title: { text: o.title, subtitle: o.subtitle },
    width: CHART_WIDTH - 260,
    height: { step: ROW_STEP },
    padding: 16,
    data: { values },
    encoding: { y },
    layer: [
      { name: "werte", transform: [{ filter: "datum.value !== null" }], ...markLayer },
      {
        name: "werte_text",
        transform: [{ filter: "datum.value !== null" }],
        mark: { type: "text", align: "left", dx: 9, fontSize: 12, color: "#1a1a1a" },
        encoding: { x: { field: "value", type: "quantitative" }, text: { field: "label", type: "nominal" } },
      },
      {
        name: "fehlend_text",
        transform: [{ filter: "datum.value === null" }],
        mark: { type: "text", align: "left", x: 4, fontSize: 12, fontStyle: "italic", color: "#444444" },
        encoding: { text: { field: "label", type: "nominal" } },
      },
    ],
    config: baseConfig(),
  } as ChartDef["spec"];
}

function missingStatus(r: ResultRow, what: string): string {
  if (r.status === "not_run") return `nicht ausgeführt – ${what}`;
  if (r.open_requests > 0) return `${what} (Abrechnung offen)`;
  return `${what} (${r.status_label})`;
}

/** Alle Diagramme eines Berichts in fester Reihenfolge; Bereiche ohne Aufgabe entfallen. */
export function buildCharts(ds: ResultDataset, opts: { eurPerUsd: number | null }): ChartDef[] {
  const charts: ChartDef[] = [];
  for (const { id, label } of AREAS) {
    const rows = ds.rows.filter((r) => r.area === id);
    if (!rows.length) continue;
    const multi = hasAttempts(rows);
    const summary = multi ? buildVerifySummary({ rows, areas: [] }) : [];
    // Vier Nachkommastellen, sonst weicht die gerundete Beschriftung von der Tabelle ab (104,7 s: 1,7 min statt 1,8 min)
    const minutesValue = (r: ResultRow) => (r.elapsed_seconds === null ? null : Number((r.elapsed_seconds / 60).toFixed(4)));
    const minutesText = (v: number) => `${deNumber(v, 1)} min`;
    const eurText = (v: number) => `${deNumber(v, 4)} €`;
    const fx = opts.eurPerUsd !== null ? `, umgerechnet mit 1 USD = ${deNumber(opts.eurPerUsd, 4)} EUR` : "";
    // v0.4.0: Versuche am Aufgabenlimit tragen dasselbe Zeichen wie Abbrüche; die Legende nennt sie nur, wenn es sie gibt
    const triangle = rows.some((r) => r.limit_reached) ? "abgebrochen oder Limit erreicht" : "abgebrochen";
    const legend = `Gestrichelte Linie = Median, Dreieck = ${triangle}, Quadrat = Infrastrukturfehler`;
    charts.push({
      name: `ergebnis-${id}`,
      kind: "ergebnis",
      area: id,
      title: `Ergebnisübersicht – ${label}`,
      description: `Status je Aufgabe im Bereich ${label}: ${rows.map((r) => `${r.task_id}${multi ? ` Versuch ${r.attempt}` : ""} ${r.status_label}${scoreDescription(r)}`).join(", ")}.`,
      spec: matrixSpec(rows, label),
    });
    charts.push({
      name: `dauer-${id}`,
      kind: "dauer",
      area: id,
      title: `Dauer je Aufgabe – ${label}`,
      description: `Gemessene End-to-End-Zeit je Aufgabe im Bereich ${label} in Minuten; Abbrüche als Dreieck, fehlende Zeiten als Text.`,
      spec: multi ? multiMeasureSpec({
        rows,
        title: `Dauer je Aufgabe – ${label}`,
        subtitle: ["End-to-End-Zeit des Arbeitsauftrags je Versuch, ohne Bewertung", legend],
        axisTitle: "Minuten",
        value: minutesValue,
        valueText: minutesText,
        missingText: (r) => missingStatus(r, "keine Zeit gemessen"),
        median: (s) => (s.elapsed_seconds === null ? null : s.elapsed_seconds.median / 60),
        summaryText: (s) => (s.elapsed_seconds === null ? "Median unbekannt" : spreadLabel(s.elapsed_seconds, (v) => minutesText(v / 60))),
        summary,
      }) : measureSpec({
        rows,
        title: `Dauer je Aufgabe – ${label}`,
        subtitle: `End-to-End-Zeit des Arbeitsauftrags ohne Bewertung; Dreieck = ${triangle}, Quadrat = Infrastrukturfehler`,
        axisTitle: "Minuten",
        value: minutesValue,
        valueText: minutesText,
        missingText: (r) => missingStatus(r, "keine Zeit gemessen"),
        mark: "point",
      }),
    });
    charts.push({
      name: `kosten-${id}`,
      kind: "kosten",
      area: id,
      title: `Kosten je Aufgabe – ${label}`,
      description: `Kandidatenkosten je Versuch im Bereich ${label} in EUR, einschließlich Fehlschlägen; offene Beträge als Text.`,
      spec: multi ? multiMeasureSpec({
        rows,
        title: `Kosten je Aufgabe – ${label}`,
        subtitle: [`Kandidatenkosten je Versuch ohne Judgekosten${fx}`, legend],
        axisTitle: "EUR",
        value: (r) => r.cost_eur,
        valueText: eurText,
        missingText: (r) => missingStatus(r, "Kosten unbekannt"),
        median: (s) => s.cost_eur?.median ?? null,
        summaryText: (s) => costSummaryLabel(s, eurText),
        summary,
      }) : measureSpec({
        rows,
        title: `Kosten je Aufgabe – ${label}`,
        subtitle: `Kandidatenkosten je Versuch ohne Judgekosten${fx}`,
        axisTitle: "EUR",
        value: (r) => r.cost_eur,
        valueText: eurText,
        missingText: (r) => missingStatus(r, "Kosten unbekannt"),
        mark: "bar",
      }),
    });
  }
  return charts;
}

/** Vega-Loader ohne Netz- und Dateizugriff: Daten stehen nur inline in der Spezifikation (Abnahmetest 32, 34). */
function offlineLoader(): ReturnType<typeof vega.loader> {
  const loader = vega.loader();
  loader.load = async (uri: string) => {
    throw new Error(`Diagramm darf keine Ressource laden: ${uri}`);
  };
  return loader;
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

interface TextItem {
  text?: unknown;
  fontSize?: number;
  fontWeight?: string | number;
}

/**
 * Textbreiten in Vega aus der Berichtsschrift statt aus der Grobschätzung. Vega sieht diese Funktion als
 * benutzerdefiniertes Maß vor (`textMetrics.width`); gesetzt wird sie bei jedem Rendern, damit das Ergebnis
 * nicht von einem früheren Aufruf abhängt.
 */
function useFontMetrics(fonts: LoadedFont[]): void {
  const by = new Map<number, GlyphWidths>(fonts.map((f) => [f.weight, metricsFor(f)]));
  const regular = by.get(400)!;
  const bold = by.get(600) ?? regular;
  // vega exportiert textMetrics (aus vega-scenegraph), die Typdefinitionen führen es nicht
  (vega as unknown as { textMetrics: { width: (item: TextItem, text?: unknown) => number } }).textMetrics.width = (item, text) => {
    const raw = text ?? item.text;
    const t = raw === null || raw === undefined ? "" : Array.isArray(raw) ? raw.join(" ") : String(raw);
    const w = item.fontWeight;
    const isBold = w === "bold" || (typeof w === "number" && w >= 600) || (typeof w === "string" && Number(w) >= 600);
    return textWidth(isBold ? bold : regular, t, item.fontSize ?? 11);
  };
}

const metricsCache = new Map<string, GlyphWidths>();
function metricsFor(f: LoadedFont): GlyphWidths {
  let m = metricsCache.get(f.sha256);
  if (!m) metricsCache.set(f.sha256, (m = parseGlyphWidths(f.data)));
  return m;
}

/** Zeichen in Diagrammtexten, die die Berichtsschrift nicht enthält (würden als Ersatzglyph erscheinen) */
export function chartTexts(chart: ChartDef): string[] {
  const spec = chart.spec as unknown as { title: { text: string; subtitle: string | string[] }; data: { values: Array<Record<string, unknown>> } };
  return [spec.title.text, ...[spec.title.subtitle].flat(), ...spec.data.values.flatMap((v) => [v.task, v.label, v.detail, v.attempt].filter((x): x is string => typeof x === "string"))];
}

/** SVG aus der Spezifikation; ergänzt `<title>` und `<desc>` (Konzept 11.4: Titel, Beschreibung, feste viewBox, Hintergrund). */
export async function renderSvg(chart: ChartDef, fonts: LoadedFont[]): Promise<string> {
  useFontMetrics(fonts);
  const compiled = vl.compile(chart.spec).spec;
  const view = new vega.View(vega.parse(compiled), { renderer: "none", loader: offlineLoader() });
  try {
    const svg = await view.toSVG();
    const meta = `<title>${xmlEscape(chart.title)}</title><desc>${xmlEscape(chart.description)}</desc>`;
    return `${svg.replace(/^<svg([^>]*)>/, (_m, attrs: string) => `<svg${attrs} role="img">${meta}`)}\n`;
  } finally {
    view.finalize();
  }
}

/** Fester Referenzrenderer (Konzept 11.4): resvg, doppelte Auflösung, keine Systemschriften, nur die Projektschrift. */
export function renderPng(svg: string, fonts: Pick<LoadedFont, "path">[]): Buffer {
  const r = new Resvg(svg, {
    fitTo: { mode: "zoom", value: 2 },
    background: "#ffffff",
    font: { loadSystemFonts: false, fontFiles: fonts.map((f) => f.path), defaultFontFamily: FONT_FAMILY, sansSerifFamily: FONT_FAMILY },
  });
  return r.render().asPng();
}

/** Stabile JSON-Darstellung einer Spezifikation (Abnahmetest 35) */
export const specJson = (chart: ChartDef) => `${JSON.stringify(chart.spec, null, 2)}\n`;
