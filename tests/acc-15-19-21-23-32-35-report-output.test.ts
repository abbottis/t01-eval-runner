// Etappe C.5, Berichtsausgabe (Konzept 11.3, 11.4, 11.6):
// 15 Pflichtdateien automatisch · 19 kein Kürzebonus bei Abbruch · 21 zwei Bereiche ohne Gesamtsieger ·
// 23 Diagramme = Datensatz, fehlend ≠ 0 · 32 SVG/HTML ohne Skripte und Netzressourcen, Schrift eingebettet ·
// 33 Referenzrenderer mit versionierter Schrift · 34 report.html ohne Netz (statisch; Browser, wo vorhanden) ·
// 35 deterministisches Rendern · 16 Neuauswertung über `npm run report` ohne Inference.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runReport } from "../src/cli/report-run.ts";
import { ATTEMPT_CELL_WIDTH, buildCharts, renderPng, renderSvg } from "../src/reporting/charts.ts";
import { checkEmbeddedFont, checkOffline } from "../src/reporting/checks.ts";
import { type Publication, writeRunReport } from "../src/reporting/bundle.ts";
import { buildDataset, type ResultRow, STATUS_LABELS } from "../src/reporting/dataset.ts";
import { parseGlyphWidths, textWidth } from "../src/reporting/font-metrics.ts";
import { loadFonts } from "../src/reporting/fonts.ts";
import { successRateText } from "../src/reporting/report.ts";
import { buildReviewList, effectiveStatus } from "../src/reporting/review.ts";
import { buildVerifySummary } from "../src/reporting/verify-summary.ts";
import { buildFixtureRun, FIXTURE_TRIALS, type FixtureRun } from "./fakes/report-fixture.ts";

let run: FixtureRun | null = null;
afterEach(async () => {
  vi.unstubAllGlobals();
  if (run) await run.h.cleanup();
  run = null;
});

const RENDERER = { version: "0.0.0", commit: "f".repeat(40) };

async function render(sub = "") {
  run ??= await buildFixtureRun();
  const outDir = sub ? join(run.dir, sub) : run.dir;
  await mkdir(outDir, { recursive: true });
  const out = await writeRunReport({ outDir, result: run.result, report: run.report, review: run.review, renderer: RENDERER });
  const read = (p: string) => readFile(join(outDir, p), "utf8");
  return { outDir, out, read, html: await read("report.html"), md: await read("report.md"), csv: await read("summary.csv") };
}

/** Einfacher CSV-Leser für summary.csv (Felder mit Komma/Semikolon in Anführungszeichen) */
function parseCsv(text: string): Array<Record<string, string>> {
  const lines = text.trim().split("\n");
  const split = (l: string) => [...l.matchAll(/("([^"]|"")*"|[^,]*)(,|$)/g)].slice(0, -1).map((m) => m[1]!.replace(/^"|"$/g, "").replace(/""/g, '"'));
  const head = split(lines[0]!);
  return lines.slice(1).map((l) => Object.fromEntries(split(l).map((v, i) => [head[i]!, v])));
}

/** Abschnitt eines Berichtsbereichs im HTML */
const section = (html: string, area: string) => html.slice(html.indexOf(`<section id="bereich-${area}"`), html.indexOf("</section>", html.indexOf(`<section id="bereich-${area}"`)));

describe("Abnahmetest 15: Pflichtausgabe", () => {
  it("schreibt JSON, CSV, Markdown, SVG, PNG, Spezifikationen, report.html und publication.json", async () => {
    const { outDir, out } = await render();
    const charts = (await readdir(join(outDir, "charts"))).sort();
    const names = ["dauer-knowledge_work", "dauer-technical", "ergebnis-knowledge_work", "ergebnis-technical", "kosten-knowledge_work", "kosten-technical"];
    expect(charts).toEqual(names.flatMap((n) => [`${n}.png`, `${n}.svg`]));
    expect((await readdir(join(outDir, "chart-specs"))).sort()).toEqual(names.map((n) => `${n}.json`));
    for (const f of ["report.json", "requests.csv", "summary.csv", "report.md", "report.html", "review.json", "review.md", "publication.json", "results.json"]) {
      expect(existsSync(join(outDir, f)), f).toBe(true);
    }
    const pub = out.publication;
    expect(pub.render_error).toBeNull();
    for (const [k, v] of Object.entries(pub.render_checks)) if (typeof v === "object") expect(v, k).toEqual({ ok: true, problems: [] });
    expect(pub.render_checks.pdf).toBe("not_requested");
    // Prüfsummen aller Diagramm- und Tabellendateien (Konzept 11.6)
    expect(pub.files.map((f) => f.path)).toEqual(expect.arrayContaining(["summary.csv", "report.html", "charts/kosten-technical.png", "chart-specs/dauer-technical.json"]));
    expect(pub.results_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pub).toMatchObject({
      claim_level: "screen_single_profile",
      preset: "screen",
      coverage_complete: false,
      allowed: { profile_comparison: false, overall_ranking: false },
      validity: { quality: "partial", cost: "provisional", time: "measured" },
      review_status: { open_cases: 1 },
      judging: { weighting: "1:1", open_conflicts: [{ trial_id: expect.stringContaining("A2"), criteria: ["C9"] }] },
    });
    expect(pub.provenance.renderer).toEqual(RENDERER);
  });
});

describe("Abnahmetest 19: kein Kürze- oder Effizienzbonus bei Abbruch", () => {
  it("ein schneller, billiger Abbruch bleibt „abgebrochen“, nie Erfolg, mit eigenem Zeichen", async () => {
    const { read, html, csv } = await render();
    const row = parseCsv(csv).find((r) => r.task_id === "A3")!;
    expect(row).toMatchObject({ status: "limit_stopped", aborted: "true", score: "", review_status: "" });
    // Unbekanntes Reasoning bleibt leer, nicht 0
    expect(row.reasoning_tokens).toBe("");
    const dauer = JSON.parse(await read("chart-specs/dauer-knowledge_work.json"));
    const a3 = dauer.data.values.find((v: { task: string }) => v.task.startsWith("A3"));
    expect(a3).toMatchObject({ status: "limit_stopped", shape: "triangle-up" });
    expect(a3.label).toContain("abgebrochen");
    const kosten = JSON.parse(await read("chart-specs/kosten-knowledge_work.json"));
    expect(kosten.data.values.find((v: { task: string }) => v.task.startsWith("A3")).label).toContain("abgebrochen");
    // Bereichszahlen: Abbruch zählt nicht als bestanden
    const ds = buildDataset(run!.result.trials, run!.report, run!.review, new Map());
    expect(ds.areas.find((a) => a.area === "knowledge_work")).toMatchObject({ passed: 1, aborted: 1, pending_review: 1, not_run: 1 });
    // Keine Effizienz- oder Rangaussage im Bericht
    for (const word of [/schnellste/i, /effizienteste/i, /günstigste/i, /kürzeste/i, /Effizienzwert/i]) expect(html).not.toMatch(word);
  });
});

describe("Abnahmetest 21: zwei Berichtsbereiche, kein Gesamtsieger", () => {
  it("trennt Wissensarbeit und Technik und bildet keinen Gesamtwert", async () => {
    const { html, md, out } = await render();
    const kw = section(html, "knowledge_work");
    const tech = section(html, "technical");
    expect(kw).toContain("Wissens- und Geschäftsarbeit (A1, A2, A3, A4)");
    expect(tech).toContain("Technik und Automation (A5, A6, A7)");
    for (const t of FIXTURE_TRIALS) {
      const own = t.area === "knowledge_work" ? kw : tech;
      const other = t.area === "knowledge_work" ? tech : kw;
      expect(own).toContain(`<th scope="row">${t.task_id} · ${t.title}</th>`);
      expect(other).not.toContain(`${t.task_id} · ${t.title}`);
    }
    expect(md.indexOf("## Wissens- und Geschäftsarbeit")).toBeLessThan(md.indexOf("## Technik und Automation"));
    for (const doc of [html, md]) {
      expect(doc).not.toMatch(/Gesamtsieger|Rangliste|Gesamtnote|Gesamtranking|Platz \d|Testsieger/i);
      expect(doc).toContain("keinen Gesamtwert über alle Aufgaben");
    }
    expect(out.publication.allowed.overall_ranking).toBe(false);
  });
});

describe("Abnahmetest 23: Diagramme und Tabellen = Ergebnisdatensatz", () => {
  it("Diagrammwerte, summary.csv und results.json stimmen überein; fehlende Werte sind Text, keine Marke", async () => {
    const { read, csv, html, outDir } = await render();
    const rows = parseCsv(csv);
    const results = JSON.parse(await read("results.json"));
    // summary.csv ↔ results.json
    expect(rows.map((r) => [r.task_id, r.status])).toEqual(results.trials.map((t: { task_id: string; status: string }) => [t.task_id, t.status]));
    for (const r of rows) {
      const t = results.trials.find((x: { task_id: string }) => x.task_id === r.task_id);
      expect(r.elapsed_seconds).toBe(t.elapsed_ms === null ? "" : String(Number((t.elapsed_ms / 1000).toFixed(1))));
    }
    // Kosten in summary.csv ↔ Kostenbuch (report.json)
    const report = JSON.parse(await read("report.json"));
    for (const r of rows.filter((x) => x.trial_id)) {
      const t = report.trials.find((x: { trial_id: string }) => x.trial_id === r.trial_id);
      expect(r.cost_usd).toBe(t.cost_usd === null ? "" : String(t.cost_usd));
    }
    for (const area of ["knowledge_work", "technical"]) {
      const own = rows.filter((r) => r.area === area);
      const dauer = JSON.parse(await read(`chart-specs/dauer-${area}.json`)).data.values;
      const kosten = JSON.parse(await read(`chart-specs/kosten-${area}.json`)).data.values;
      const ergebnis = JSON.parse(await read(`chart-specs/ergebnis-${area}.json`)).data.values;
      expect(dauer.map((v: { value: number | null }) => v.value)).toEqual(own.map((r) => (r.elapsed_seconds === "" ? null : Number((Number(r.elapsed_seconds) / 60).toFixed(4)))));
      expect(kosten.map((v: { value: number | null }) => v.value)).toEqual(own.map((r) => (r.cost_eur === "" ? null : Number(r.cost_eur))));
      expect(ergebnis.map((v: { status: string }) => v.status)).toEqual(own.map((r) => r.status));
      // Zeilenreihenfolge fest wie im Datensatz, auch wenn Werte fehlen
      for (const n of ["dauer", "kosten", "ergebnis"]) {
        const spec = JSON.parse(await read(`chart-specs/${n}-${area}.json`));
        expect(spec.encoding.y.scale.domain, n).toEqual(own.map((r) => `${r.task_id} · ${r.title}`));
      }
      // Im SVG genau eine Marke je vorhandenem Wert; fehlende Werte nur als Text
      for (const [name, values, cls] of [[`dauer-${area}`, dauer, "mark-symbol"], [`kosten-${area}`, kosten, "mark-rect"]] as const) {
        const svg = await readFile(join(outDir, "charts", `${name}.svg`), "utf8");
        const group = svg.match(new RegExp(`<g class="${cls} role-mark werte_marks"[^>]*>(.*?)</g>`))?.[1] ?? "";
        expect((group.match(/<path/g) ?? []).length, name).toBe(values.filter((v: { value: number | null }) => v.value !== null).length);
        for (const v of values.filter((x: { value: number | null }) => x.value === null)) expect(svg).toContain(v.label.replace(/&/g, "&amp;"));
      }
    }
    // Offene Kosten (A2) und nicht ausgeführte Aufgabe (A4) nie als 0
    expect(rows.find((r) => r.task_id === "A2")!.cost_eur).toBe("");
    expect(rows.find((r) => r.task_id === "A4")!.cost_eur).toBe("");
    const kw = section(html, "knowledge_work");
    expect(kw).toContain("Kosten unbekannt (Abrechnung offen)");
    expect(kw).toContain("nicht ausgeführt – Kosten unbekannt");
    expect(kw).toMatch(/A4 · Notizen nach Schema<\/th>(<td>[^<]*<\/td>){8}<td>–<\/td>/);
    // Judge-Einzelwerte und Mittelwert sichtbar (Konzept 6.2, 11.2)
    expect(kw).toContain("<td>16/20</td><td>18</td><td>14</td><td>4</td>");
    expect(kw).toContain('<th scope="col">Judge A (judge-a)</th><th scope="col">Judge B (judge-b)</th>');
  });
});

describe("Abnahmetest 32: ohne Skripte und Netzressourcen, Schrift eingebettet", () => {
  it("alle SVG und report.html bestehen die Prüfung; Markdown verweist nur auf vorhandene PNGs", async () => {
    const { outDir, html, md } = await render();
    for (const f of (await readdir(join(outDir, "charts"))).filter((n) => n.endsWith(".svg"))) {
      const svg = await readFile(join(outDir, "charts", f), "utf8");
      expect(checkOffline(svg, "svg"), f).toEqual({ ok: true, problems: [] });
      expect(svg).toMatch(/^<svg[^>]* viewBox="0 0 \d+ \d+"/);
      expect(svg).toMatch(/<title>[^<]+<\/title><desc>[^<]+<\/desc><rect width="\d+" height="\d+" fill="#ffffff"/);
    }
    expect(checkOffline(html, "html")).toEqual({ ok: true, problems: [] });
    expect(checkEmbeddedFont(html, "IBM Plex Sans")).toEqual({ ok: true, problems: [] });
    expect(html).not.toMatch(/<script|<img|<link/i);
    const images = [...md.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1]!);
    expect(images).toHaveLength(6);
    for (const p of images) {
      expect(p).toMatch(/^charts\/[a-z_-]+\.png$/);
      expect(existsSync(join(outDir, p))).toBe(true);
    }
  });

  it("die Prüfung erkennt Skripte, foreignObject, Ereignisattribute und externe Verweise", () => {
    const base = '<svg viewBox="0 0 1 1"><title>t</title><desc>d</desc>';
    const bad = [
      `${base}<script>alert(1)</script></svg>`,
      `${base}<foreignObject></foreignObject></svg>`,
      `${base}<rect onload="x()"/></svg>`,
      `${base}<image href="https://example.com/a.png"/></svg>`,
      `${base}<style>@import "x.css";</style></svg>`,
      `${base}<rect style="fill:url(http://example.com/p)"/></svg>`,
    ];
    for (const b of bad) expect(checkOffline(b, "svg").ok, b).toBe(false);
    expect(checkOffline('<html><head><link rel="stylesheet" href="a.css"></head></html>', "html").ok).toBe(false);
    expect(checkOffline('<html><body><img src="charts/a.png"></body></html>', "html").ok).toBe(false);
    expect(checkOffline(`${base}<rect fill="url(#g)"/></svg>`, "svg").ok).toBe(true);
    expect(checkEmbeddedFont('<style>@font-face{font-family:"IBM Plex Sans";src:url(fonts/a.ttf)}</style>', "IBM Plex Sans").ok).toBe(false);
  });
});

describe("Abnahmetest 33: Referenzrenderer mit versionierter Schrift", () => {
  it("PNG in doppelter Größe; der Text kommt aus der Projektschrift", async () => {
    run = await buildFixtureRun();
    const fonts = await loadFonts();
    const ds = buildDataset(run.result.trials, run.report, run.review, new Map());
    const chart = buildCharts(ds, { eurPerUsd: 0.9 })[0]!;
    const svg = await renderSvg(chart, fonts);
    const png = renderPng(svg, fonts);
    const [, w, h] = svg.match(/^<svg[^>]* width="(\d+)" height="(\d+)"/)!;
    expect(png.readUInt32BE(16)).toBe(2 * Number(w));
    expect(png.readUInt32BE(20)).toBe(2 * Number(h));
    // Gegenprobe: ohne Schrift rendert resvg keinen Text, das Bild unterscheidet sich
    const withoutFont = renderPng(svg, []);
    expect(withoutFont.equals(png)).toBe(false);
    expect(withoutFont.length).toBeLessThan(png.length);
  });

  it("verweigert eine ausgetauschte Schriftdatei", async () => {
    const mod = await import("../src/reporting/fonts.ts");
    const orig = mod.FONT_FILES[0]!.sha256;
    (mod.FONT_FILES as unknown as Array<{ sha256: string }>)[0]!.sha256 = "0".repeat(64);
    try {
      await expect(loadFonts()).rejects.toThrow(/Prüfsumme/);
    } finally {
      (mod.FONT_FILES as unknown as Array<{ sha256: string }>)[0]!.sha256 = orig;
    }
  });
});

describe("Abnahmetest 34: report.html ohne Netz", () => {
  it("enthält keine Netzanfrage und lädt im Browser vollständig, wo Chromium verfügbar ist", async () => {
    const { outDir, html } = await render();
    expect(checkOffline(html, "html").ok).toBe(true);
    let playwrightAvailable = false;
    try {
      createRequire(import.meta.url).resolve("playwright");
      playwrightAvailable = true;
    } catch {
      playwrightAvailable = false;
    }
    if (!playwrightAvailable) return; // CI ohne Browser: statische Prüfung oben; Browserprüfung in test:mac
    const probe = resolve(import.meta.dirname, "fixtures/report-probe/report-offline-probe.mjs");
    execFileSync(process.execPath, [probe, "--artifacts", outDir, "--out", outDir], { stdio: "pipe", timeout: 60_000 });
    const res = JSON.parse(await readFile(join(outDir, "report-probe.json"), "utf8"));
    expect(res.blocked).toEqual([]);
    expect(res.errors).toEqual([]);
    expect(res.requests.every((u: string) => u.startsWith("file:"))).toBe(true);
    expect(res.faces.sort()).toEqual(["400:loaded", "600:loaded"]);
    expect(res).toMatchObject({ svgs: 6, scripts: 0, overflow: false, sections: ["bereich-knowledge_work", "bereich-technical"] });
  }, 90_000);
});

describe("Abnahmetest 35: deterministisches Rendern", () => {
  it("zweimal dieselben Daten ergeben identische Spezifikationen, SVGs und Dokumente", async () => {
    const a = await render("r1");
    const b = await render("r2");
    for (const dir of ["chart-specs", "charts"]) {
      for (const f of await readdir(join(a.outDir, dir))) {
        if (f.endsWith(".png")) continue; // PNG-Gleichheit ist nicht verlangt
        expect(await readFile(join(b.outDir, dir, f), "utf8"), f).toBe(await readFile(join(a.outDir, dir, f), "utf8"));
      }
    }
    expect(b.html).toBe(a.html);
    expect(b.md).toBe(a.md);
    expect(b.csv).toBe(a.csv);
    // Zeitstempel stehen nicht in den Grafikdaten
    for (const f of await readdir(join(a.outDir, "chart-specs"))) expect(await readFile(join(a.outDir, "chart-specs", f), "utf8")).not.toMatch(/20\d\d-\d\d-\d\dT/);
  });
});

describe("Abnahmetest 16: Neuauswertung mit npm run report", () => {
  it("baut alle Berichtsdateien aus Rohdaten neu, ohne Netz, mit menschlicher Prüfung", async () => {
    const first = await render();
    const fetchSpy = vi.fn(() => {
      throw new Error("Netzaufruf in der Neuauswertung");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const before = JSON.parse(await first.read("publication.json")) as Publication;
    const out: string[] = [];
    expect(await runReport(["--run", first.outDir], { renderer: RENDERER, log: (s) => out.push(s), err: (s) => out.push(s) })).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    const after = JSON.parse(await first.read("publication.json")) as Publication;
    expect(after.files).toEqual(before.files);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ render_checks_failed: [], render_error: null });

    // Menschliche Prüfung nachträglich: erscheint als „menschlich geprüft“, Judgewerte bleiben
    await mkdir(join(first.outDir, "reviews"), { recursive: true });
    const trial = run!.result.trials.find((t) => t.task_id === "A2")!.trial_id!;
    await writeFile(join(first.outDir, "reviews", `${trial}.json`), JSON.stringify({ review_version: 1, trial_id: trial, reviewer: "Tobias", reviewed_at: "2026-11-23T12:00:00Z", criteria: [{ id: "C9", points: 2, reason: "Beleg vorhanden" }], critical_flags: [{ id: "invented_figure", confirmed: false, reason: "Quelle S. 3" }] }));
    expect(await runReport(["--run", first.outDir], { renderer: RENDERER, log: () => {}, err: (s) => out.push(s) })).toBe(0);
    const csv = parseCsv(await first.read("summary.csv")).find((r) => r.task_id === "A2")!;
    expect(csv).toMatchObject({ review_status: "checked", judge_a: "18", judge_b: "14", score: "16" });
    expect(await first.read("report.html")).toContain("menschlich geprüft");
  });

  it("alter Lauf ohne Bereich im Datensatz: braucht --suite, sonst klare Fehlermeldung", async () => {
    run = await buildFixtureRun({ withAreaInRecords: false });
    await expect(writeRunReport({ outDir: join(run.dir, "x"), result: run.result, report: run.report, review: run.review, renderer: RENDERER })).rejects.toThrow(/Bereich und Titel fehlen für A1/);
    await rm(join(run.dir, "x"), { recursive: true, force: true });
  });
});

describe("Menschliche Prüfung in den Zählungen (v0.3.2, Konzept 6.2)", () => {
  const review = (trial_id: string, o: { criteria?: Array<[string, 0 | 1 | 2]>; flags?: Array<[string, boolean]> }) =>
    ({
      review_version: 1, trial_id, reviewer: "Tobias", reviewed_at: "2026-11-23T12:00:00Z", note: "Belege gelesen",
      criteria: (o.criteria ?? []).map(([id, points]) => ({ id, points, reason: "geprüft" })),
      critical_flags: (o.flags ?? []).map(([id, confirmed]) => ({ id, confirmed, reason: "geprüft" })),
    }) as const;

  /** Schreibt die Prüfung, baut den Bericht über `npm run report` neu und liest die Ausgaben */
  async function rerender(taskId: string, o: Parameters<typeof review>[1]) {
    const first = await render();
    const before = await first.read("results.json");
    const trial = run!.result.trials.find((t) => t.task_id === taskId)!.trial_id!;
    await mkdir(join(first.outDir, "reviews"), { recursive: true });
    await writeFile(join(first.outDir, "reviews", `${trial}.json`), JSON.stringify(review(trial, o)));
    const errors: string[] = [];
    expect(await runReport(["--run", first.outDir], { renderer: RENDERER, log: () => {}, err: (s) => errors.push(s) }), errors.join()).toBe(0);
    expect(await first.read("results.json")).toBe(before);
    const md = await first.read("report.md");
    return {
      trial,
      md,
      html: await first.read("report.html"),
      row: parseCsv(await first.read("summary.csv")).find((r) => r.task_id === taskId)!,
      report: JSON.parse(await first.read("report.json")) as FixtureRun["report"],
      pub: JSON.parse(await first.read("publication.json")) as Publication,
      chart: await first.read("chart-specs/ergebnis-knowledge_work.json"),
    };
  }

  it("löst einen offenen Fall als bestanden auf; der automatische Status bleibt sichtbar", async () => {
    const r = await rerender("A2", { criteria: [["C9", 2]], flags: [["invented_figure", false]] });
    expect(r.row).toMatchObject({ status: "passed", status_automatic: "pending_review", review_status: "checked", score: "16", human_score: "18", human_pass: "true", judge_a: "18", judge_b: "14" });
    expect(r.report.status_counts).toMatchObject({ passed: 3, failed: 1, pending_review: 0, limit_stopped: 1 });
    expect(r.report.outcome).toMatchObject({ passed: 3, failed: 1, aborted: 1, pending_review: 0, attempted: 5, success_rate: 0.6, final: true });
    expect(r.report.trials.find((t) => t.trial_id === r.trial)).toMatchObject({ status: "passed", status_automatic: "pending_review" });
    expect(r.report.trials.find((t) => t.task_id === "A1")).not.toHaveProperty("status_automatic");
    expect(r.pub.review_status).toEqual({ open_cases: 0, must_review: [], human_checked: 1 });
    expect(r.pub.judging.open_conflicts).toEqual([]);
    expect(r.pub.warnings.join()).not.toMatch(/Bestehensentscheidung/);
    for (const doc of [r.md, r.html]) {
      expect(doc).toContain("bestanden 3, offene Bestehensurteile 0");
      expect(doc).toContain("bestanden (menschliche Prüfung; automatisch: vorläufig");
      expect(doc).not.toContain("Solange Fälle offen sind");
      expect(doc).toContain("Keine offenen Prüffälle.");
      expect(doc).toContain("Menschlich geprüfte Fälle");
      expect(doc).toContain("Tobias, 2026-11-23T12:00:00Z");
    }
    expect(r.md).toContain("| passed (geprüft; automatisch pending_review) |");
    expect(r.chart).toContain("bestanden · 18/20*");
    expect(r.chart).toContain("* menschlich geprüft");
  });

  it("löst einen offenen Fall als nicht bestanden auf, wenn das Flag bestätigt ist", async () => {
    const r = await rerender("A2", { criteria: [["C9", 2]], flags: [["invented_figure", true]] });
    expect(r.row).toMatchObject({ status: "failed", status_automatic: "pending_review", human_score: "18", human_pass: "false" });
    expect(r.report.outcome).toMatchObject({ passed: 2, failed: 2, pending_review: 0, success_rate: 0.4, final: true });
    expect(r.md).toContain("bestanden 2, offene Bestehensurteile 0");
  });

  it("dreht ein automatisches Ergebnis in Tabellen, Kopfzeile und Betreiberteil", async () => {
    const r = await rerender("A1", { criteria: [["C5", 0], ["C6", 0]] });
    expect(r.row).toMatchObject({ status: "failed", status_automatic: "passed", score: "18", human_score: "14" });
    expect(r.report.status_counts).toMatchObject({ passed: 1, failed: 2, pending_review: 1 });
    expect(r.md).toContain("bestanden 1, offene Bestehensurteile 1");
  });

  it("entscheidet nicht, solange die Prüfung ein Flag oder einen Konflikt auslässt", async () => {
    const r = await rerender("A2", { criteria: [["C9", 2]] });
    expect(r.row).toMatchObject({ status: "pending_review", review_status: "needs_review", human_pass: "" });
    expect(r.pub.review_status).toEqual({ open_cases: 1, must_review: [r.trial], human_checked: 0 });
    expect(r.md).toContain("Prüfung von Tobias unvollständig, nicht entschieden: invented_figure");
  });

  it("macht aus einem abgebrochenen Trial nie ein Ergebnis", async () => {
    expect(effectiveStatus("limit_stopped", { pass: true })).toBe("limit_stopped");
    expect(effectiveStatus("infra_error", { pass: true })).toBe("infra_error");
    expect(effectiveStatus("not_run", { pass: true })).toBe("not_run");
    run = await buildFixtureRun();
    const t = run.result.trials.find((x) => x.task_id === "A1")!;
    t.status = "limit_stopped";
    t.reason = "Bearbeitungszeit abgelaufen";
    const { trial_id } = t;
    const list = buildReviewList(run.result.trials, { current: null, humanReviews: new Map([[trial_id!, review(trial_id!, {}) as never]]) });
    const ds = buildDataset(run.result.trials, run.report, list, new Map());
    const row = ds.rows.find((x) => x.task_id === "A1")!;
    expect(row).toMatchObject({ status: "limit_stopped", aborted: true, human_decided: false, human_pass: true });
    expect(ds.areas[0]).toMatchObject({ passed: 0, aborted: 2 });
  });

  it("Verify-Tabelle zählt das geprüfte Ergebnis und kennzeichnet den Versuch", async () => {
    run = await buildFixtureRun();
    const id = run.result.trials.find((x) => x.task_id === "A2")!.trial_id!;
    const list = buildReviewList(run.result.trials, { current: null, humanReviews: new Map([[id, review(id, { criteria: [["C9", 2]], flags: [["invented_figure", true]] }) as never]]) });
    const row = buildVerifySummary(buildDataset(run.result.trials, run.report, list, new Map())).find((r) => r.task_id === "A2")!;
    expect(row).toMatchObject({ passed: 0, failed: 1, pending_review: 0, human_checked: 1, statuses: ["nicht bestanden (geprüft)"] });
  });
});

describe("Diagramme mit mehreren Versuchen (v0.3.3, Konzept 11.3)", () => {
  type Value = { kind: string; task: string; attempt: string; value: number | null; label: string; shape?: string };
  const values = (spec: unknown) => (spec as { data: { values: Value[] } }).data.values;

  /** Drei Versuche je Aufgabe aus dem simulierten Screen; Zeit und Kosten je Versuch verschieden */
  async function threeAttempts(change: (r: ResultRow) => ResultRow = (r) => r) {
    run = await buildFixtureRun();
    const base = buildDataset(run.result.trials, run.report, run.review, new Map()).rows;
    const rows = [1, 2, 3].flatMap((attempt) =>
      base.map((r) => change({ ...r, attempt, trial_id: r.trial_id && `${r.trial_id}-${attempt}`, elapsed_seconds: r.elapsed_seconds && r.elapsed_seconds * attempt, cost_eur: r.cost_eur && r.cost_eur * attempt })),
    );
    const charts = buildCharts({ rows, areas: [] }, { eurPerUsd: 0.9 });
    return { rows, charts, summary: buildVerifySummary({ rows, areas: [] }), chart: (n: string) => charts.find((c) => c.name === n)! };
  }

  it("zeigt je Versuch einen eigenen Punkt und summiert nie; Median wie in der Verify-Tabelle", async () => {
    const { rows, summary, chart } = await threeAttempts();
    const spec = chart("kosten-technical").spec;
    const v = values(spec);
    const a7 = rows.filter((r) => r.task_id === "A7").map((r) => r.cost_eur);
    expect(v.filter((x) => x.kind === "versuch" && x.task.startsWith("A7")).map((x) => [x.attempt, x.value])).toEqual(a7.map((c, i) => [`Versuch ${i + 1}`, c]));
    // Balken würden bei gleicher Zeile gestapelt
    expect(JSON.stringify(spec)).not.toContain('"bar"');
    const median = v.find((x) => x.kind === "median" && x.task.startsWith("A7"))!;
    const s = summary.find((x) => x.task_id === "A7")!;
    expect(median.value).toBe(s.cost_eur!.median);
    expect(median.value).toBe(a7[1]);
    expect(median.label).toMatch(/^Median 0,\d{4} € \(0,\d{4} € bis 0,\d{4} €\); je Erfolg 0,\d{4} €$/);
    expect(values(chart("dauer-technical").spec).find((x) => x.kind === "median" && x.task.startsWith("A7"))!.label).toBe("Median 42,2 min (21,1 min bis 63,3 min)");
    expect(values(chart("dauer-knowledge_work").spec).filter((x) => x.task.startsWith("A3") && x.kind === "versuch").every((x) => x.shape === "triangle-up" && x.label.includes("abgebrochen"))).toBe(true);
  });

  it("zeigt ohne vollständige Abrechnung keinen Median, ohne Erfolg keinen Betrag je Erfolg", async () => {
    const { chart } = await threeAttempts((r) => (r.task_id === "A7" && r.attempt === 2 ? { ...r, cost_eur: null, open_requests: 1 } : r));
    const v = values(chart("kosten-technical").spec);
    expect(v.find((x) => x.kind === "median" && x.task.startsWith("A7"))).toMatchObject({ value: null, label: "Median offen: 2 von 3 Versuchen abgerechnet; Kosten je Erfolg offen" });
    expect(v.find((x) => x.task.startsWith("A7") && x.attempt === "Versuch 2")).toMatchObject({ value: null, label: "2: Kosten unbekannt (Abrechnung offen)" });
    expect(v.find((x) => x.kind === "median" && x.task.startsWith("A5"))!.label).toMatch(/; kein Erfolg$/);
  });

  it("jede Beschriftung der Ergebnisübersicht passt in ihre Zelle", async () => {
    const fonts = await loadFonts();
    const width = (weight: number, text: string, size: number) => textWidth(parseGlyphWidths(fonts.find((f) => f.weight === weight)!.data), text, size);
    for (const label of Object.values(STATUS_LABELS)) expect(width(600, label, 13), label).toBeLessThan(ATTEMPT_CELL_WIDTH - 4);
    for (const detail of ["Budgetgrenze", "Punkte offen", "17,5/20*"]) expect(width(400, detail, 12), detail).toBeLessThan(ATTEMPT_CELL_WIDTH - 4);
    const { chart } = await threeAttempts((r) => (r.task_id === "A5" && r.attempt === 3 ? { ...r, status: "limit_stopped", status_label: "abgebrochen", aborted: true, reason: "budget_role" } : r));
    const v = values(chart("ergebnis-technical").spec) as unknown as Array<{ task: string; attempt: string; label: string; detail: string }>;
    expect(v.find((x) => x.task.startsWith("A7"))).toMatchObject({ label: "bestanden", detail: "20/20" });
    expect(v.find((x) => x.task.startsWith("A5") && x.attempt === "Versuch 3")).toMatchObject({ label: "abgebrochen", detail: "Budgetgrenze" });
  });

  it("rendert ohne Warnung der Diagrammbibliothek und ohne Netzverweis", async () => {
    const { charts } = await threeAttempts();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fonts = await loadFonts();
    try {
      for (const c of charts) expect(checkOffline(await renderSvg(c, fonts), "svg"), c.name).toEqual({ ok: true, problems: [] });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Erfolgsquote mit Abbrüchen (v0.3.3, Konzept 6.3)", () => {
  const data = (c: Partial<Record<keyof typeof STATUS_LABELS, number>>, budget_stops = 0) => {
    const status_counts = { passed: 0, failed: 0, limit_stopped: 0, infra_error: 0, not_run: 0, pending_review: 0, ...c };
    const attempted = status_counts.passed + status_counts.failed + status_counts.limit_stopped + status_counts.pending_review;
    return { status_counts, outcome: { passed: status_counts.passed, failed: status_counts.failed, aborted: status_counts.limit_stopped, pending_review: status_counts.pending_review, budget_stops, attempted, success_rate: null, success_rate_provisional_min: null, cost_per_success_usd: null, final: status_counts.pending_review === 0 } };
  };

  it("schreibt die Zahlen aus und nennt Abbrüche, Budgetgrenze und nicht mitgezählte Trials", () => {
    expect(successRateText(data({ passed: 1, limit_stopped: 6 }))).toBe("1 von 7 (14,3 %); 6 der 7 Trials abgebrochen");
    expect(successRateText(data({ passed: 2, limit_stopped: 19 }, 3))).toBe("2 von 21 (9,5 %); 19 der 21 Trials abgebrochen, darunter 3 an der Budgetgrenze des Experiments (sagt nichts über das Modell)");
    expect(successRateText(data({ passed: 1, failed: 1, infra_error: 1 }))).toBe("1 von 2 (50,0 %); nicht mitgezählt: 1 Infrastrukturfehler");
    expect(successRateText(data({ infra_error: 2 }))).toBe("unbekannt, kein Trial mit Ergebnis");
    expect(successRateText(data({ passed: 2, limit_stopped: 1, pending_review: 1 }))).toBe("vorläufig, mindestens 2 von 4 (50,0 %); 1 der 4 Trials abgebrochen; 1 offen");
  });

  it("zählt Abbrüche im Nenner und weist Budgetabbrüche aus dem Grund in results.json aus", async () => {
    run = await buildFixtureRun();
    const t = run.result.trials.find((x) => x.task_id === "A3")!;
    t.reason = "budget_role";
    await writeFile(join(run.dir, "results.json"), JSON.stringify(run.result));
    expect(run.report.outcome).toMatchObject({ passed: 2, failed: 1, aborted: 1, budget_stops: 0, attempted: 5, success_rate: null, success_rate_provisional_min: 0.4 });
    expect(await runReport(["--run", run.dir], { renderer: RENDERER, log: () => {}, err: () => {} })).toBe(0);
    const report = JSON.parse(await readFile(join(run.dir, "report.json"), "utf8")) as FixtureRun["report"];
    expect(report.outcome).toMatchObject({ aborted: 1, budget_stops: 1, attempted: 5 });
    expect(await readFile(join(run.dir, "report.md"), "utf8")).toContain("Quote: vorläufig, mindestens 2 von 5 (40,0 %); 1 der 5 Trials abgebrochen, darunter 1 an der Budgetgrenze des Experiments (sagt nichts über das Modell); 1 offen; nicht mitgezählt: 1 Infrastrukturfehler.");
  });
});

describe("Budgetabbruch im Bericht (v0.3.1, Befund Grok-Verify 2026-12-23)", () => {
  it("nennt Trials, die an der Budgetgrenze endeten, in publication.json", async () => {
    run = await buildFixtureRun();
    const t = run.result.trials.find((x) => x.task_id === "A5")!;
    t.status = "limit_stopped";
    t.reason = "budget_role";
    const { read } = await render();
    const pub = JSON.parse(await read("publication.json")) as Publication;
    expect(pub.warnings).toContain(`1 Trial(s) durch die Budgetgrenze beendet (${t.trial_id}): gebundene Reservierungen zählen nach Konzept 7.4 Punkt 1 mit, der Abbruch sagt nichts über das Modell; kein Ersatz nach 7.1`);
  });

  it("ohne Budgetabbruch kein Hinweis", async () => {
    run = await buildFixtureRun();
    const { read } = await render();
    const pub = JSON.parse(await read("publication.json")) as Publication;
    expect(pub.warnings.join("\n")).not.toContain("Budgetgrenze");
  });
});

describe("Reasoning-Deckel im Bericht (Befund C.6)", () => {
  it("nennt einen nicht verbindlichen Deckel und reine Reasoning-Antworten in Methodik, Tabelle, CSV und publication.json", async () => {
    run = await buildFixtureRun();
    run.report.manifest.reasoning_cap = { control: "effort" };
    const a1 = run.report.trials.find((t) => t.task_id === "A1" && t.role === "candidate")!;
    a1.reasoning_exhausted = 2;
    const { html, md, csv, read } = await render();
    expect(html).toContain("Reasoning-Deckel");
    expect(html).toContain("Route ohne Token-Budget: Effort-Stufe statt Deckel gesendet, nicht verbindlich");
    expect(md).toContain("2 Antworten nur Reasoning, abgeschnitten");
    expect(parseCsv(csv).find((r) => r.task_id === "A1")!.reasoning_exhausted).toBe("2");
    expect(parseCsv(csv).find((r) => r.task_id === "A5")!.reasoning_exhausted).toBe("0");
    const pub = JSON.parse(await read("publication.json")) as Publication;
    expect(pub.warnings).toEqual(expect.arrayContaining([
      "Reasoning-Deckel nicht verbindlich: Route ohne Token-Budget: Effort-Stufe statt Deckel gesendet, nicht verbindlich",
      "2 Kandidatenantwort(en) bestanden nur aus Reasoning und wurden abgeschnitten (A1)",
    ]));
  });

  it("Budget-Route ohne reine Reasoning-Antworten: keine Warnung", async () => {
    run = await buildFixtureRun();
    run.report.manifest.reasoning_cap = { control: "budget" };
    const { html, read } = await render();
    expect(html).toContain("verbindlich als Token-Budget je Request");
    const pub = JSON.parse(await read("publication.json")) as Publication;
    expect(pub.warnings.join("\n")).not.toContain("Reasoning");
  });
});
