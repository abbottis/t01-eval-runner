import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScreenResult } from "../controller/screen.ts";
import { type AbortedSource, type AbortedWork, renderAbortedCsv } from "./aborted-grades.ts";
import { buildCharts, type ChartDef, chartTexts, renderPng, renderSvg, specJson } from "./charts.ts";
import { checkEmbeddedFont, checkOffline, markdownImages, type OfflineCheck } from "./checks.ts";
import { buildDataset, renderSummaryCsv, type ResultDataset, type TaskInfo } from "./dataset.ts";
import { type DocumentInput, FX_MAX_AGE_DAYS, fxAgeDays, guardText, OUTPUT_OVER_LIMIT_WARNING, outputOverLimitNote, reasoningCapText, renderFullMarkdown, renderHtml } from "./document.ts";
import { missingGlyphs, parseGlyphWidths } from "./font-metrics.ts";
import { FONT_FAMILY, FONT_FILES, loadFonts } from "./fonts.ts";
import { type ReportData, renderRejectionsCsv, renderRequestsCsv } from "./report.ts";
import { type ReviewList, renderReviewMarkdown } from "./review.ts";
import { buildVerifySummary, isBudgetStop, renderVerifySummaryCsv } from "./verify-summary.ts";
import type { SettlementSummary } from "../accounting/settlement-files.ts";

/**
 * Pflichtausgabe eines Laufs (Konzept 11.4, Abnahmetest 15): JSON, CSV, Markdown, SVG, PNG, Diagrammspezifikationen,
 * eigenständiges `report.html` und `publication.json` mit Prüfsummen und Renderprüfungen (Konzept 11.6).
 * Alles aus gespeicherten Rohdaten, ohne Modell- und Netzaufruf (Abnahmetest 9, 16, 40).
 * Scheitert das Rendern der Grafiken, bleiben Daten und Tabellen gültig; der Fehler steht in `publication.json`.
 */

export const PUBLICATION_VERSION = 1;

/** Hinweis zur Kostenquelle Key-Restverbrauch mit allen gebuchten Abrechnungen (v0.3.1) */
export function keyResidualWarning(settlements: SettlementSummary[]): string {
  const list = settlements.map((s) => `${s.file} vom ${s.created_at.slice(0, 16).replace("T", " ")} UTC: ${s.residual_usd.toFixed(6)} USD auf ${s.open_requests} Request(s)`);
  return `Kosten teilweise aus dem Key-Restverbrauch (Konzept 1.6, 7.4 Punkt 6): Tokens dieser Requests unbekannt${list.length ? `; ${list.join("; ")}` : ""}`;
}

/** Nur Abrechnungen, die Requests dieses Berichts betreffen: Ein Screen-Bericht nennt keine Buchung auf Verify-Requests (v0.3.2) */
export function settlementsInReport(settlements: SettlementSummary[], requests: Array<{ request_id: string }>): SettlementSummary[] {
  const ids = new Set(requests.map((r) => r.request_id));
  return settlements.filter((s) => !s.request_ids || s.request_ids.some((id) => ids.has(id)));
}

export interface RunReportInput {
  outDir: string;
  result: Pick<ScreenResult, "experiment_id" | "run_id" | "coverage" | "stop_reason" | "trials">;
  report: ReportData;
  review: ReviewList;
  /** Bereich und Titel je Aufgabe für Läufe vor C.5 (aus dem Suite-Manifest) */
  taskInfo?: Map<string, TaskInfo>;
  /** Gebuchte Schlussabrechnungen über den Key-Verbrauch im Ordner des Kostenbuchs (v0.3.1) */
  settlements?: SettlementSummary[];
  /** Nachträglich geprüfter Arbeitsstand abgebrochener Trials (v0.3.4); ohne ihn bleibt der Bericht unverändert */
  aborted?: AbortedWork;
  /** Stand des Runners, der den Bericht erzeugt (bei Neuauswertung neuer als der Laufstand) */
  renderer: { version: string; commit: string };
}

export interface RenderChecks {
  svg_offline: OfflineCheck;
  html_offline: OfflineCheck;
  html_font_embedded: OfflineCheck;
  markdown_images_present: OfflineCheck;
  glyphs_in_font: OfflineCheck;
  png_rendered: OfflineCheck;
  /** Optionaler Export (Konzept 11.4); kein Pilotblocker */
  pdf: "not_requested";
}

export interface Publication {
  publication_version: typeof PUBLICATION_VERSION;
  /** Aussageebene: Screen eines Profils; kein Profilvergleich (Konzept 11.6, Abnahmetest 30) */
  claim_level: "screen_single_profile" | "verify_single_profile";
  preset: string;
  run_id: string;
  experiment_id: string;
  profile_id: string;
  model: string;
  coverage_complete: boolean;
  allowed: { profile_comparison: false; overall_ranking: false };
  validity: {
    /** final: alle geplanten Aufgaben bewertet, nichts offen; provisional: Bestehensentscheidungen offen; partial: Aufgaben fehlen */
    quality: "final" | "provisional" | "partial";
    /** provisional, solange ein Request nicht abgerechnet ist */
    cost: "final" | "provisional";
    time: "measured";
  };
  review_status: { open_cases: number; must_review: string[]; human_checked: number };
  warnings: string[];
  provenance: {
    suite: ReportData["manifest"]["suite"];
    runner: { version: string; commit: string };
    renderer: { version: string; commit: string };
    grader_images: NonNullable<ReportData["manifest"]["grader_images"]> | null;
    font: { family: string; files: Array<{ file: string; sha256: string }> };
    /** Herkunft des Arbeitsstands abgebrochener Trials (v0.3.4); fehlt ohne `aborted-grades.json` */
    aborted_grades?: AbortedSource[];
  };
  judging: {
    weighting: "1:1";
    pair: ReportData["manifest"]["judges"] | null;
    open_conflicts: Array<{ trial_id: string; criteria: string[] }>;
  };
  results_sha256: string | null;
  files: Array<{ path: string; sha256: string; bytes: number }>;
  render_checks: RenderChecks;
  render_error: string | null;
  generated_at: string;
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const ok = (problems: string[]): OfflineCheck => ({ ok: problems.length === 0, problems });

export async function writeRunReport(input: RunReportInput): Promise<{ files: string[]; dataset: ResultDataset; publication: Publication }> {
  const { outDir, result, report, review } = input;
  const settlements = settlementsInReport(input.settlements ?? [], report.requests);
  const dataset = buildDataset(result.trials, report, review, input.taskInfo ?? new Map());
  const written = new Map<string, string | Buffer>();
  const put = (path: string, content: string | Buffer) => written.set(path, content);

  put("report.json", `${JSON.stringify(report, null, 2)}\n`);
  put("requests.csv", renderRequestsCsv(report));
  put("rejections.csv", renderRejectionsCsv(report));
  put("review.json", `${JSON.stringify(review, null, 2)}\n`);
  put("review.md", renderReviewMarkdown(review));
  put("summary.csv", renderSummaryCsv(dataset));
  // Verify (v0.3.0): Übersicht je Aufgabe über alle drei Versuche
  const verifyRows = report.manifest.preset === "verify" ? buildVerifySummary(dataset) : null;
  if (verifyRows) put("verify-summary.csv", renderVerifySummaryCsv(verifyRows));

  if (input.aborted) put("aborted-work.csv", renderAbortedCsv([...input.aborted.trials.values()]));

  let renderError: string | null = null;
  const charts: Array<{ def: ChartDef; svg: string }> = [];
  const svgProblems: string[] = [];
  const glyphProblems: string[] = [];
  const pngProblems: string[] = [];
  let fonts: Awaited<ReturnType<typeof loadFonts>> = [];
  try {
    fonts = await loadFonts();
    const regular = parseGlyphWidths(fonts.find((f) => f.weight === 400)!.data);
    for (const def of buildCharts(dataset, { eurPerUsd: report.budget.eur_per_usd })) {
      const svg = await renderSvg(def, fonts);
      const check = checkOffline(svg, "svg");
      svgProblems.push(...check.problems.map((p) => `${def.name}.svg: ${p}`));
      const missing = missingGlyphs(regular, chartTexts(def).join(" "));
      if (missing.length) glyphProblems.push(`${def.name}: ${missing.join(" ")}`);
      const png = renderPng(svg, fonts);
      if (png.length < 100 || png.readUInt32BE(0) !== 0x89504e47) pngProblems.push(`${def.name}.png: keine PNG-Datei`);
      put(`chart-specs/${def.name}.json`, specJson(def));
      put(`charts/${def.name}.svg`, svg);
      put(`charts/${def.name}.png`, png);
      charts.push({ def, svg });
    }
  } catch (e) {
    renderError = (e as Error).message;
    charts.length = 0;
  }

  const doc: DocumentInput = {
    runId: result.run_id,
    experimentId: result.experiment_id,
    report,
    dataset,
    review,
    // Bestanden wie in allen Tabellen, also mit menschlichen Prüfungen; `results.json` behält den automatischen Stand
    coverage: { ...result.coverage, passed: dataset.rows.filter((r) => r.status === "passed").length },
    stopReason: result.stop_reason,
    charts,
    ...(verifyRows ? { verify: verifyRows } : {}),
    ...(input.aborted ? { aborted: input.aborted } : {}),
  };
  const md = renderFullMarkdown(doc);
  put("report.md", md);
  if (fonts.length) put("report.html", renderHtml(doc, fonts));

  await mkdir(join(outDir, "charts"), { recursive: true });
  await mkdir(join(outDir, "chart-specs"), { recursive: true });
  for (const [path, content] of written) await writeFile(join(outDir, path), content);

  const html = written.get("report.html");
  const missingImages: string[] = [];
  for (const img of markdownImages(md)) {
    try {
      await access(join(outDir, img));
    } catch {
      missingImages.push(img);
    }
  }
  const renderChecks: RenderChecks = {
    svg_offline: ok(svgProblems),
    html_offline: html ? checkOffline(String(html), "html") : ok(["report.html fehlt"]),
    html_font_embedded: html ? checkEmbeddedFont(String(html), FONT_FAMILY) : ok(["report.html fehlt"]),
    markdown_images_present: ok(missingImages),
    glyphs_in_font: ok(glyphProblems),
    png_rendered: ok(renderError ? [`Rendern fehlgeschlagen: ${renderError}`, ...pngProblems] : pngProblems),
    pdf: "not_requested",
  };

  let resultsSha: string | null = null;
  try {
    resultsSha = sha256(await readFile(join(outDir, "results.json")));
  } catch {
    resultsSha = null;
  }
  const m = report.manifest;
  const rows = dataset.rows;
  const pending = rows.filter((r) => r.status === "pending_review").length;
  // v0.4.0: Ein bewerteter Versuch am Aufgabenlimit ist gültig ausgeführt und zählt zur Abdeckung (Konzept 9)
  const completed = rows.filter((r) => r.evaluated).length;
  const atCap = rows.filter((r) => r.responses_at_cap > 0);
  const guarded = rows.filter((r) => (r.guard_removed ?? 0) + (r.guard_left ?? 0) > 0);
  const limitReached = rows.filter((r) => r.limit_reached);
  const openCost = rows.some((r) => r.open_requests > 0) || report.budget.total.open_usd > 0;
  const exhausted = rows.filter((r) => r.reasoning_exhausted > 0);
  const overLimit = rows.filter((r) => r.output_over_limit > 0);
  const budgetStops = rows.filter(isBudgetStop);
  const graded = [...(input.aborted?.trials.values() ?? [])].filter((t) => t.outcome === "graded");
  const warnings = [
    m.preset === "verify" ? "Verify: drei Versuche je Aufgabe einschließlich Screen, Einzelprofilbericht ohne Profilvergleich" : "Screen: ein Versuch je Aufgabe, kein Profilvergleich",
    ...(m.verify?.condition_warnings ?? []),
    ...(rows.some((r) => r.cost_sources.includes("key_residual")) ? [keyResidualWarning(settlements)] : []),
    ...(budgetStops.length ? [`${budgetStops.length} Trial(s) durch die Budgetgrenze beendet (${budgetStops.map((r) => r.trial_id).join(", ")}): gebundene Reservierungen zählen nach Konzept 7.4 Punkt 1 mit, der Abbruch sagt nichts über das Modell; kein Ersatz nach 7.1`] : []),
    ...(graded.length ? [`${graded.length} abgebrochene(r) Trial(s) mit nachträglich technisch geprüftem Arbeitsstand: kein bestandenes Ergebnis, zählt in keiner Quote`] : []),
    ...(m.suite.provenance.mode !== "locked" ? ["unveröffentlichter Suitestand, nicht zur Veröffentlichung"] : []),
    ...(m.tokenizer?.estimate_gate === "incremental" && !m.tokenizer.estimate_rule ? ["Inputschätzung im Prüfmodus (--estimate-gate incremental), nicht zur Veröffentlichung"] : []),
    ...(m.runner_commit.endsWith("+dirty") || m.runner_commit === "unbekannt" ? [`Runnerstand nicht eindeutig: ${m.runner_commit}`] : []),
    ...(result.stop_reason ? [`Lauf gestoppt: ${result.stop_reason}`] : []),
    ...(pending ? [`${pending} Bestehensentscheidung(en) offen`] : []),
    ...(openCost ? ["Abrechnung teilweise offen, Kosten vorläufig"] : []),
    ...(m.route && m.route.provider_order === null ? ["Kandidatenroute nicht festgelegt: OpenRouter wählt den Anbieter, Preis aus /models"] : []),
    ...(m.reasoning_cap && (m.reasoning_cap.control === "effort" || m.reasoning_cap.control === "unknown") ? [`Reasoning-Deckel nicht verbindlich: ${reasoningCapText(m.reasoning_cap.control)}`] : []),
    ...(exhausted.length ? [`${exhausted.reduce((a, r) => a + r.reasoning_exhausted, 0)} Kandidatenantwort(en) bestanden nur aus Reasoning und wurden abgeschnitten (${[...new Set(exhausted.map((r) => r.task_id))].join(", ")})`] : []),
    ...(overLimit.length ? [`${OUTPUT_OVER_LIMIT_WARNING}: ${outputOverLimitNote(overLimit.reduce((a, r) => a + r.output_over_limit, 0))} (${[...new Set(overLimit.map((r) => r.task_id))].join(", ")})`] : []),
    ...(limitReached.length ? [`${limitReached.length} Versuch(e) am Aufgabenlimit (${limitReached.map((r) => r.trial_id).join(", ")}): bewertet, zählt nicht als bestanden`] : []),
    ...(atCap.length ? [`${atCap.reduce((a, r) => a + r.responses_at_cap, 0)} Kandidatenantwort(en) endeten am Höchstwert je Antwort, davon ${atCap.reduce((a, r) => a + r.responses_without_content, 0)} ohne Text und ohne Werkzeugaufruf (${[...new Set(atCap.map((r) => r.task_id))].join(", ")})`] : []),
    ...(guarded.length ? [`Schutz der Prüfung: ${guardText(guarded)}`] : []),
    ...(fxAgeDays(m) !== null && fxAgeDays(m)! > FX_MAX_AGE_DAYS ? [`Kurs vom ${m.fx.rate_date} war beim Lauf ${fxAgeDays(m)} Tage alt`] : []),
    ...(renderError ? [`Grafiken nicht erzeugt: ${renderError}`] : []),
  ];
  const files = [...written.entries()]
    .map(([path, content]) => ({ path, sha256: sha256(content), bytes: Buffer.byteLength(content) }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const publication: Publication = {
    publication_version: PUBLICATION_VERSION,
    claim_level: m.preset === "verify" ? "verify_single_profile" : "screen_single_profile",
    preset: m.preset ?? "screen",
    run_id: result.run_id,
    experiment_id: result.experiment_id,
    profile_id: m.profile_id,
    model: m.model,
    coverage_complete: completed === rows.length && rows.length > 0,
    allowed: { profile_comparison: false, overall_ranking: false },
    validity: {
      quality: completed < rows.length ? "partial" : pending ? "provisional" : "final",
      cost: openCost ? "provisional" : "final",
      time: "measured",
    },
    review_status: { open_cases: pending, must_review: review.must_review, human_checked: review.items.filter((i) => i.review_status === "checked").length },
    warnings,
    provenance: {
      suite: m.suite,
      runner: { version: m.runner_version, commit: m.runner_commit },
      renderer: input.renderer,
      grader_images: m.grader_images ?? null,
      font: { family: FONT_FAMILY, files: FONT_FILES.map((f) => ({ file: f.file, sha256: f.sha256 })) },
      ...(input.aborted ? { aborted_grades: input.aborted.sources } : {}),
    },
    judging: {
      weighting: "1:1",
      pair: m.judges ?? null,
      open_conflicts: rows.filter((r) => r.trial_id && r.criterion_conflicts.length && r.review_status !== "checked").map((r) => ({ trial_id: r.trial_id!, criteria: r.criterion_conflicts })),
    },
    results_sha256: resultsSha,
    files,
    render_checks: renderChecks,
    render_error: renderError,
    generated_at: m.generated_at,
  };
  await writeFile(join(outDir, "publication.json"), `${JSON.stringify(publication, null, 2)}\n`);
  return { files: [...files.map((f) => join(outDir, f.path)), join(outDir, "publication.json")], dataset, publication };
}
