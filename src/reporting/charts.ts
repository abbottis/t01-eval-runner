import { Resvg } from "@resvg/resvg-js";
import * as vega from "vega";
import * as vl from "vega-lite";
import type { TopLevelSpec } from "vega-lite";
import type { TrialStatus } from "../../contracts/index.ts";
import { type Area, AREAS, type ResultDataset, type ResultRow, STATUS_LABELS } from "./dataset.ts";
import { type GlyphWidths, parseGlyphWidths, textWidth } from "./font-metrics.ts";
import { FONT_FAMILY, FONT_STACK, type LoadedFont } from "./fonts.ts";

/**
 * Feste Diagramme (Konzept 11.3, 11.4): Vega-Lite-Spezifikationen aus dem Berichtsdatensatz, gerendert in Node.
 * Je Berichtsbereich Ergebnisübersicht, Dauer und Kosten; nur Screen mit einem Profil (kein Profilvergleich).
 * Fehlende Werte erscheinen als Text, nie als Marke bei 0 (Abnahmetest 23). Keine Zeitstempel in den Spezifikationen,
 * damit gleiche Daten gleiche Spezifikationen und SVGs ergeben (Abnahmetest 35).
 */

export const CHART_WIDTH = 560;
const ROW_STEP = 34;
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

function matrixSpec(rows: ResultRow[], areaLabel: string): ChartDef["spec"] {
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
    charts.push({
      name: `ergebnis-${id}`,
      kind: "ergebnis",
      area: id,
      title: `Ergebnisübersicht – ${label}`,
      description: `Status je Aufgabe im Bereich ${label}: ${rows.map((r) => `${r.task_id} ${r.status_label}${scoreDescription(r)}`).join(", ")}.`,
      spec: matrixSpec(rows, label),
    });
    charts.push({
      name: `dauer-${id}`,
      kind: "dauer",
      area: id,
      title: `Dauer je Aufgabe – ${label}`,
      description: `Gemessene End-to-End-Zeit je Aufgabe im Bereich ${label} in Minuten; Abbrüche als Dreieck, fehlende Zeiten als Text.`,
      spec: measureSpec({
        rows,
        title: `Dauer je Aufgabe – ${label}`,
        subtitle: "End-to-End-Zeit des Arbeitsauftrags ohne Bewertung; Dreieck = abgebrochen, Quadrat = Infrastrukturfehler",
        axisTitle: "Minuten",
        value: (r) => (r.elapsed_seconds === null ? null : Number((r.elapsed_seconds / 60).toFixed(2))),
        valueText: (v) => `${deNumber(v, 1)} min`,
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
      spec: measureSpec({
        rows,
        title: `Kosten je Aufgabe – ${label}`,
        subtitle: `Kandidatenkosten je Versuch ohne Judgekosten${opts.eurPerUsd !== null ? `, umgerechnet mit 1 USD = ${deNumber(opts.eurPerUsd, 4)} EUR` : ""}`,
        axisTitle: "EUR",
        value: (r) => r.cost_eur,
        valueText: (v) => `${deNumber(v, 4)} €`,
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
  const spec = chart.spec as unknown as { title: { text: string; subtitle: string }; data: { values: Array<Record<string, unknown>> } };
  return [spec.title.text, spec.title.subtitle, ...spec.data.values.flatMap((v) => [v.task, v.label, v.attempt].filter((x): x is string => typeof x === "string"))];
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
