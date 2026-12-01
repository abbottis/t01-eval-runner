// Etappe C.3: Kalibrier- und Vorprüfungsbefehl, simuliert (Abnahmetest 45, Konzept 6.1). Keine echten Modellaufrufe.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CalibrationConfig, type CalibrationReference, FxRate, RoutePrice } from "../contracts/index.ts";
import { type CalibrationJudgment, computeMetrics } from "../src/calibration/metrics.ts";
import { calibrationWorstCaseUsd, evidenceCheck, evidenceSegments, type CalibrateOptions, runCalibration } from "../src/calibration/run.ts";
import { parseCalibrationConfig } from "../src/calibration/config.ts";
import { gitCommit } from "../src/cli/runner-state.ts";
import { aggregate } from "../src/grading/aggregate.ts";
import type { JudgeVoteResult } from "../src/grading/judge.ts";
import { resolveJudgeRoutes } from "../src/provider/judge-routes.ts";
import { routePriceForProviders, thinkingOffBlocker } from "../src/provider/openrouter-models.ts";
import { loadSuite } from "../src/suite/load.ts";
import { buildCalibrationSuite, DEFAULT_ITEMS, type FixtureItem, FULL, JUDGE_FIXTURE, LOW, type Pts, reference, SPECS, voteBody } from "./fakes/calibration-fixture.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";
import { LocalGraderRunner } from "./fakes/local-grader-runner.ts";
import { JUDGE_TOKENIZER_FACTORS } from "../src/accounting/tokenizer-factors.ts";

const FX = FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-11-08T08:00:00Z" });
const PRICE = RoutePrice.parse({ currency: "USD", unit: "per_million_tokens", input: 1, output: 4, source: "test-fixture", retrieved_at: "2026-11-08T08:00:00Z" });
const SCORING = { max_points: 20, pass_threshold: 16 };
const FIXTURE = JUDGE_FIXTURE;
const buildSuite = buildCalibrationSuite;
const vote = (judge: string, pts: Pts, flags: string[] = []): JudgeVoteResult => ({ judge_id: judge, model: `${judge}/m`, status: "valid", attempts: 1, error: null, vote: voteBody(pts, flags) });
const grade = () => ({ grade_version: 1 as const, task_id: "A1", criteria: SPECS.map((c, i) => ({ id: c.id, points: i < 3 ? (2 as const) : null, method: "x", evidence: "e" })), critical_flags: [] });
function judgment(item: string, kind: "good" | "faulty" | "control", repeat: number, a: Pts, b: Pts, flagsA: string[] = []): CalibrationJudgment {
  const votes = [vote("judge-a", a, flagsA), vote("judge-b", b)];
  return { item_id: item, task_id: "A1", kind, repeat, votes, result: aggregate({ criteria: SPECS, grades: [grade()], votes, scoring: SCORING }) };
}

describe("Abnahmetest 45: Metriken gegen Referenzurteile", () => {
  const metrics = (js: CalibrationJudgment[], refs: CalibrationReference[]) =>
    computeMetrics({ judgments: js, references: new Map(refs.map((r) => [r.item_id, r])), criteriaByTask: new Map([["A1", SPECS]]), scoring: SCORING, judgeIds: ["judge-a", "judge-b"] });

  it("zählt Bestehensfehler je Judge und für den Mittelwert getrennt", () => {
    // Fehlerhaftes Artefakt: A lässt es bestehen (20), B nicht (8); Mittelwert 14 → nicht bestanden
    const [g] = metrics([judgment("f1", "faulty", 1, FULL, LOW)], [reference("f1", LOW, false)]);
    const by = Object.fromEntries(g!.raters.map((r) => [r.rater, r]));
    expect(by["judge-a"]).toMatchObject({ n: 1, false_pass: 1, false_fail: 0, mae_total: 12 });
    expect(by["judge-b"]).toMatchObject({ false_pass: 0, mae_total: 0, mae_criterion: 0 });
    expect(by.mittelwert).toMatchObject({ false_pass: 0, mae_total: 6 });
  });

  it("übersehener kritischer Fehler: Referenz meldet ihn, Judge nicht; Mittelwert nur, wenn keiner ihn meldet", () => {
    const [g] = metrics([judgment("f1", "faulty", 1, FULL, FULL, ["erfunden"])], [reference("f1", LOW, false, ["erfunden"])]);
    const by = Object.fromEntries(g!.raters.map((r) => [r.rater, r]));
    expect(by["judge-a"]!.missed_critical).toBe(0);
    expect(by["judge-b"]!.missed_critical).toBe(1);
    expect(by.mittelwert!.missed_critical).toBe(0);
  });

  it("gemeinsamer Fehler beider Judges wird gezählt, nicht als Bestätigung gewertet", () => {
    const [g] = metrics([judgment("f1", "faulty", 1, FULL, FULL)], [reference("f1", LOW, false)]);
    // Beide geben überall 2, Referenz hat 6 Kriterien unter 2
    expect(g!.shared_errors).toBe(6);
    expect(g!.raters.find((r) => r.rater === "mittelwert")!.false_pass).toBe(1);
  });

  it("Wiederholungsstreuung und Wechsel der Bestehensentscheidung", () => {
    const js = [judgment("g1", "good", 1, FULL, FULL), judgment("g1", "good", 2, [2, 2, 2, 2, 2, 0, 0], FULL), judgment("g1", "good", 3, [2, 2, 2, 2, 0, 0, 0], FULL)];
    const [g] = metrics(js, [reference("g1", FULL, true)]);
    const a = g!.raters.find((r) => r.rater === "judge-a")!;
    // Totale 20, 16, 14: bestanden, bestanden, nicht bestanden
    expect(a.pass_flips).toBe(1);
    expect(a.repeat_spread).toBeCloseTo(6 / 7);
    expect(g!.raters.find((r) => r.rater === "judge-b")!.repeat_spread).toBe(0);
  });

  it("Kontrollartefakte werden getrennt ausgewertet", () => {
    const groups = metrics([judgment("g1", "good", 1, FULL, FULL), judgment("c1", "control", 1, FULL, FULL)], [reference("g1", FULL, true), reference("c1", FULL, true)]);
    expect(groups.map((g) => g.subset)).toEqual(["control", "tuning"]);
  });

  it("Konflikt- und Prüfquote", () => {
    const [g] = metrics([judgment("g1", "good", 1, FULL, [0, 2, 2, 2, 2, 2, 2])], [reference("g1", FULL, true)]);
    expect(g!.conflict_rate).toBe(1);
    expect(g!.needs_review_rate).toBe(1);
  });
});

describe("Routenpreis und Pflicht-Reasoning", () => {
  const endpoints = [
    { provider_name: "OpenAI", tag: "openai", pricing: { prompt: "0.000002", completion: "0.00001" } },
    { provider_name: "OpenAI", tag: "openai/fast", pricing: { prompt: "0.000004", completion: "0.00002" } },
    { provider_name: "Google AI Studio", tag: "google-ai-studio", pricing: { prompt: "0.00000075", completion: "0.00000375" } },
  ];
  it("nimmt bei fester Route genau den Endpunkt mit diesem Tag, nicht die teurere Variante", () => {
    expect(routePriceForProviders("openai/x", endpoints, ["openai"], "t", "2026-11-08T00:00:00Z")).toMatchObject({ input: 0.000002, output: 0.00001 });
  });
  it("mehrere erlaubte Anbieter: je Feld der höchste Preis", () => {
    expect(routePriceForProviders("x/y", endpoints, ["google-ai-studio", "openai"], "t", "2026-11-08T00:00:00Z")).toMatchObject({ input: 0.000002, output: 0.00001 });
  });
  it("unbekannter Anbieter ist ein Fehler", () => {
    expect(() => routePriceForProviders("x/y", endpoints, ["vertex"], "t", "2026-11-08T00:00:00Z")).toThrow(/nicht unter den Endpunkten/);
  });
  it("thinking off auf Routen mit Pflicht-Reasoning wird abgelehnt", () => {
    expect(thinkingOffBlocker({ id: "g/f", reasoning: { mandatory: true } }, "off")).toMatch(/reasoning.mandatory/);
    expect(thinkingOffBlocker({ id: "g/f", reasoning: { mandatory: false, supported_efforts: ["low", "high"] } }, "off")).toMatch(/kein Effort none/);
    expect(thinkingOffBlocker({ id: "g/f", reasoning: { mandatory: false, supported_efforts: ["none", "low"] } }, "off")).toBeNull();
    expect(thinkingOffBlocker({ id: "g/f", reasoning: { mandatory: true } }, "standard")).toBeNull();
    expect(thinkingOffBlocker({ id: "g/f" }, "off")).toBeNull();
  });
  it("Judge-Routen: Endpunktpreis bei provider_order, Ablehnung bei Pflicht-Reasoning mit off", async () => {
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/models")) return Response.json({ data: [{ id: "familie-a/judge-a", pricing: { prompt: "0.00001", completion: "0.00001" } }, { id: "familie-b/judge-b", pricing: { prompt: "0.000001", completion: "0.000001" }, reasoning: { mandatory: true } }] });
      if (url.includes("/models/familie-a/judge-a/endpoints")) return Response.json({ data: { endpoints: [{ tag: "anbieter-a", pricing: { prompt: "0.000003", completion: "0.000006" } }] } });
      return new Response("nicht gefunden", { status: 404 });
    }) as typeof fetch;
    const suite = await loadSuite({ dir: FIXTURE, devMode: true });
    const r = await resolveJudgeRoutes("http://fake/api/v1", suite.manifest.judges, fetchImpl);
    expect(r.prices["judge-a"]).toMatchObject({ input: 0.000003, output: 0.000006 });
    expect(r.blockers).toEqual(["Judge judge-b: familie-b/judge-b: Route erlaubt kein Non-Thinking (reasoning.mandatory)"]);
  });
  it("Judge-Routen: Preisstaffel über der Input-Grenze des Judges zählt nicht (Befund Screen 2026-12-01)", async () => {
    const tiers = [{ min_prompt_tokens: 10_000_000, prompt: "0.00009", completion: "0.00009" }, { min_prompt_tokens: 1, prompt: "0.000005" }];
    const fetchImpl = (async (url: string) => {
      if (url.endsWith("/models")) return Response.json({ data: [{ id: "familie-a/judge-a", pricing: { prompt: "0.00001", completion: "0.00001" } }, { id: "familie-b/judge-b", pricing: { prompt: "0.000001", completion: "0.000001" } }] });
      if (url.includes("/models/familie-a/judge-a/endpoints")) return Response.json({ data: { endpoints: [{ tag: "anbieter-a", pricing: { prompt: "0.000003", completion: "0.000006", overrides: tiers } }] } });
      return new Response("nicht gefunden", { status: 404 });
    }) as typeof fetch;
    const suite = await loadSuite({ dir: FIXTURE, devMode: true });
    const r = await resolveJudgeRoutes("http://fake/api/v1", suite.manifest.judges, fetchImpl);
    expect(r.prices["judge-a"]).toMatchObject({ input: 0.000005, output: 0.000006 });
  });
});

describe("Kalibrier-Konfiguration", () => {
  it("Beispielkonfiguration ist gültig", async () => {
    const c = parseCalibrationConfig(await readFile(new URL("../config/kalibrierung-example.yaml", import.meta.url), "utf8"));
    expect(c).toMatchObject({ budget_eur: 10, repeats: 3, tokenizer_factor: null });
  });
  it("lehnt mehr als 5 Wiederholungen ab", () => {
    expect(() => parseCalibrationConfig(`calibration_config_version: 1\nprovider: {adapter: openrouter, base_url: "https://x.y/api", api_key_env: K}\nbudget_eur: 1\ntokenizer_factor: null\nrepeats: 6\nmax_minutes: 1\n`)).toThrow(/repeats/);
  });
});

describe("Worst Case und Belege", () => {
  it("Artefakte × Wiederholungen × Judges × 2 Versuche × Limits × Tarif", async () => {
    const suite = await loadSuite({ dir: FIXTURE, devMode: true });
    const wc = calibrationWorstCaseUsd(10, suite.manifest.judges!.judges, { "judge-a": PRICE, "judge-b": PRICE });
    // je Judge und Versuch 8000 × 1e-6 + 2000 × 4e-6 = 0,016 USD
    expect(wc.usd).toBeCloseTo(10 * 2 * 2 * 0.016);
    expect(calibrationWorstCaseUsd(1, suite.manifest.judges!.judges, {}).missing).toEqual(["judge-a", "judge-b"]);
  });
  it("Belege mit Anführungszeichen, Vorsatz, Trennern und Markdown im Material (Befund Vorprüfung 2026-11-10)", () => {
    const text = "## Hinweis zu den Quellen\nDie ausgewerteten Studien messen Unterschiedliches.\n1. **Landingpage für Google Search überarbeiten.** Der Leadeinbruch Mitte Oktober zeigt etwas.";
    const input = { judge_input_version: 1 as const, task_id: "A1", material: [{ label: "Artikel", text }] };
    const v = (evidence: string): JudgeVoteResult => ({ judge_id: "a", model: "a/m", status: "valid", attempts: 1, error: null, vote: { criteria: [{ id: "C4", points: 2, evidence, reason: "r" }], critical_flags: [] } });
    expect(evidenceCheck(v("„Hinweis zu den Quellen“ / „Die ausgewerteten Studien messen Unterschiedliches.“"), input)).toEqual({ found: 1, total: 1 });
    expect(evidenceCheck(v("Artikel: „Landingpage für Google Search überarbeiten. Der Leadeinbruch Mitte Oktober zeigt etwas.“"), input)).toEqual({ found: 1, total: 1 });
    expect(evidenceCheck(v("Material 1, Maßnahme 1: Landingpage für Google Search überarbeiten. […] Mitte Oktober zeigt etwas."), input)).toEqual({ found: 1, total: 1 });
    // Eine nicht vorhandene Teilstelle macht den ganzen Beleg ungültig
    expect(evidenceCheck(v("„Hinweis zu den Quellen“; „Diese Stelle gibt es nicht im Material“"), input)).toEqual({ found: 0, total: 1 });
    // Teilstellen unter 8 Zeichen zählen nicht
    expect(evidenceSegments("„kurz“")).toEqual([]);
  });

  it("Groß/Klein, PDF-Silbentrennung, Einfügungen in Klammern und Montagen über Absätze (Befund Kalibrierung 2026-11-10)", () => {
    const text = [
      "Bewertungsregel: Hier gilt: keine erfundene Korrektur, nicht ohne Beleg als Druckfehler erklären.",
      "In dieser Welle wurde erfragt, ob das Unternehmen im Zeit- raum 2022–2024 KI ge- nutzt hat. Bitkom- und ifo-Werte folgen.",
      "Zudem beruhen Q2 und Q3 auf derselben Bitkom-Befragung.",
      "## CHANGES.md",
      "berlinOffsetMinutes hat die Sommerzeit nach Monaten bestimmt.",
      "Die Umstellung in Europe/Berlin erfolgt aber am letzten Sonntag.",
      "Jetzt wird der Umstellungszeitpunkt allgemein berechnet.",
    ].join("\n");
    const input = { judge_input_version: 1 as const, task_id: "A1", material: [{ label: "Material", text }] };
    const v = (evidence: string): JudgeVoteResult => ({ judge_id: "a", model: "a/m", status: "valid", attempts: 1, error: null, vote: { criteria: [{ id: "C4", points: 2, evidence, reason: "r" }], critical_flags: [] } });
    const ok = (e: string) => expect(evidenceCheck(v(e), input)).toEqual({ found: 1, total: 1 });
    const no = (e: string) => expect(evidenceCheck(v(e), input)).toEqual({ found: 0, total: 1 });
    ok("„Keine erfundene Korrektur, nicht ohne Beleg als Druckfehler erklären“");
    ok("„ob das Unternehmen im Zeitraum 2022–2024 KI genutzt hat“");
    ok("„Bitkom- und ifo-Werte folgen.“");
    ok("Q2 und Q3 [beruhen] auf derselben Bitkom-Befragung.");
    ok("berlinOffsetMinutes hat die Sommerzeit nach Monaten bestimmt. Jetzt wird der Umstellungszeitpunkt allgemein berechnet.");
    ok("berlinOffsetMinutes hat die Sommerzeit nach Monaten bestimmt.\nJetzt wird der Umstellungszeitpunkt allgemein berechnet.");
    // Weiterhin nicht gefunden: erfundener Satz, erfundener zweiter Satz einer Montage, Paraphrase
    no("„Wer jetzt nicht einsteigt, verliert den Anschluss.“");
    no("berlinOffsetMinutes hat die Sommerzeit nach Monaten bestimmt. Der Fehler betraf nur das Jahr 2026 allein.");
    no("Q2 und Q3 [beruhen] auf zwei getrennten Befragungen.");
    no("im Zeitraum 2022 bis 2024 genutzt");
  });

  it("Platzhalter, JSON-Maskierung und mitzitierte Materialmarkierungen (Befund Kalibrierung 2026-11-29)", () => {
    const material = [
      { label: "README.md", text: "[Datei fehlt im Arbeitsergebnis.]" },
      { label: "config.json", text: '{\n  "password": "admin123",\n  "url": "https://example.test/api"\n}' },
      { label: "Artikel", text: "## Zusammenfassung\nBelastbarer ist vor allem der Trend über drei Jahre." },
      { label: "app.js", text: 'const msg = "{\\"ok\\": true}";' },
    ];
    const input = { judge_input_version: 1 as const, task_id: "A5", material };
    const v = (evidence: string): JudgeVoteResult => ({ judge_id: "a", model: "a/m", status: "valid", attempts: 1, error: null, vote: { criteria: [{ id: "C4", points: 0, evidence, reason: "r" }], critical_flags: [] } });
    const ok = (e: string) => expect(evidenceCheck(v(e), input), e).toEqual({ found: 1, total: 1 });
    const no = (e: string) => expect(evidenceCheck(v(e), input), e).toEqual({ found: 0, total: 1 });
    // Platzhalter des Runners für eine fehlende Datei, auch mit Vorsatz
    ok("[Datei fehlt im Arbeitsergebnis.]");
    ok("README.md: [Datei fehlt im Arbeitsergebnis.]");
    // Zitat aus JSON mit maskierten Anführungszeichen, auch über Zeilen
    ok('\\"password\\": \\"admin123\\"');
    ok('{\\n  \\"password\\": \\"admin123\\",');
    // Material enthält selbst maskierte Anführungszeichen: die unveränderte Lesart passt
    ok('const msg = "{\\"ok\\": true}";');
    // Mitzitierte Kopf- und Endzeilen des Prompts
    ok("=== MATERIAL 3 [0123456789ab]: Artikel ===\n## Zusammenfassung\nBelastbarer ist vor allem der Trend über drei Jahre.");
    ok("Belastbarer ist vor allem der Trend über drei Jahre. === ENDE MATERIAL 3 [0123456789ab] ===");
    // Weiterhin nicht gefunden: abweichender Wortlaut, erfundener Wert, nur eine Markierung
    no("Belastbar ist vor allem der Trend über drei Jahre.");
    no('\\"password\\": \\"geheim999\\"');
    no("[Datei fehlt im Ergebnis.]");
    no("=== MATERIAL 1 [0123456789ab]: README.md ===");
  });

  it("JSON-Montagen mit kurzen Werten und mitzitierte Materialbezeichnungen (Befund Kalibrierung 2026-11-29, A3/A7)", () => {
    const material = [
      { label: "Arbeitsergebnis: README.md", text: "[Datei fehlt im Arbeitsergebnis.]" },
      {
        label: "Arbeitsergebnis: requirements.json",
        text: [
          "{",
          '  "requirements": [',
          '    { "id": "R7", "title": "Aktualisierte Datenschutzerklärung", "priority": "must", "sources": ["B-9"], "estimate_ids": ["S7"], "note": null },',
          '    { "id": "R11", "title": "Test und Go-live bis 12.03.2027 mit Go-live-Koordination", "priority": "must", "sources": ["B-2", "K-4", "K-6"], "estimate_ids": ["S11", "S12"], "note": null },',
          '    { "id": "R12", "title": "Projektleitung und Abstimmungen", "priority": "must", "sources": ["K-5", "T-1"], "estimate_ids": ["S13"], "note": null }',
          "  ]",
          "}",
        ].join("\n"),
      },
      {
        label: "Arbeitsergebnis: plan.json",
        text: '{\n  "tasks": [\n    { "id": "T1", "title": "Projektleitung und Abstimmungen", "estimate_id": "S13", "role": "pl", "effort_pt": 5 },\n    { "id": "T9", "estimate_id": "S11" },\n    { "id": "T10", "estimate_id": "S12" }\n  ]\n}',
      },
    ];
    const input = { judge_input_version: 1 as const, task_id: "A3", material };
    const v = (evidence: string): JudgeVoteResult => ({ judge_id: "a", model: "a/m", status: "valid", attempts: 1, error: null, vote: { criteria: [{ id: "C1", points: 0, evidence, reason: "r" }], critical_flags: [] } });
    const ok = (e: string) => expect(evidenceCheck(v(e), input), e).toEqual({ found: 1, total: 1 });
    const no = (e: string) => expect(evidenceCheck(v(e), input), e).toEqual({ found: 0, total: 1 });
    // Sol a3-c1: Felder mehrerer Objekte und Dateien, kurze Werte wie "must" zwischen den Zitaten
    ok('requirements.json: "id": "R11", "title": "Test und Go-live bis 12.03.2027 mit Go-live-Koordination", "priority": "must"; "id": "R12", "title": "Projektleitung und Abstimmungen", "priority": "must". plan.json: "estimate_id": "S11"; "estimate_id": "S12"; "estimate_id": "S13".');
    // Sol a3-g1: deutsche Anführungszeichen um JSON mit geraden Anführungszeichen
    ok('requirements.json: „"id": "R12", "title": "Projektleitung und Abstimmungen", "priority": "must"“; plan.json: „"estimate_id": "S13", "role": "pl", "effort_pt": 5“');
    // Qwen a3-f1: maskiertes JSON-Objekt in Anführungszeichen, danach Kommentar des Judges
    ok('requirements.json enthält zu B-9 nur: "{ \\"id\\": \\"R7\\", \\"title\\": \\"Aktualisierte Datenschutzerklärung\\", \\"priority\\": \\"must\\", \\"sources\\": [\\"B-9\\"], \\"estimate_ids\\": [\\"S7\\"], \\"note\\": null }" – eine Anforderung zur Cookie-Einwilligung fehlt.');
    // Bisherige Lesart bleibt: ganzes Objekt in geraden Anführungszeichen ohne Maskierung
    ok('requirements.json: "{ "id": "R11", "title": "Test und Go-live bis 12.03.2027 mit Go-live-Koordination", "priority": "must", "sources": ["B-2", "K-4", "K-6"], "estimate_ids": ["S11", "S12"], "note": null }"');
    // a7-f2: gekürzte Kopfzeile, Bezeichnung mit „===“ oder mit doppeltem Vorsatz
    ok("=== MATERIAL 1 ... Arbeitsergebnis: README.md === [Datei fehlt im Arbeitsergebnis.]");
    ok("Arbeitsergebnis: README.md === [Datei fehlt im Arbeitsergebnis.]");
    ok("Arbeitsergebnis: README.md: „[Datei fehlt im Arbeitsergebnis.]“");
    // Weiterhin nicht gefunden: erfundener Titel neben echten kurzen Werten, erfundener Text hinter einer Bezeichnung
    no('requirements.json: "id": "R12", "title": "Projektleitung und Steuerung", "priority": "must". plan.json: "estimate_id": "S13".');
    no('requirements.json: "id": "R11", "title": "Test und Go-live bis 12.03.2027 mit Go-live-Koordination"; "title": "Cookie-Einwilligung einbinden"');
    no("Arbeitsergebnis: README.md === [Datei leer im Arbeitsergebnis.]");
    no("Arbeitsergebnis: requirements.json: Cookie-Einwilligung fehlt vollständig");
  });

  it("Belegstelle zählt nur, wenn sie wörtlich im Material steht", () => {
    const input = { judge_input_version: 1 as const, task_id: "A1", material: [{ label: "Artikel", text: "Text mit Beleg   C4 und\nBeleg C5." }] };
    expect(evidenceCheck(vote("a", FULL), input)).toEqual({ found: 2, total: 7 });
  });
});

// ---------- Ende-zu-Ende mit Fixture-Kalibrierset ----------

const usage = (p: number, c: number, reasoning = 0) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c, completion_tokens_details: { reasoning_tokens: reasoning } });
const CONFIG = parseCalibrationConfig(`
calibration_config_version: 1
provider:
  adapter: openrouter
  base_url: https://openrouter.ai/api/v1
  api_key_env: OPENROUTER_API_KEY
budget_eur: 10
tokenizer_factor: null
repeats: 2
max_minutes: 30
`);

let dir: string;
let fake: FakeOpenRouter;
let fakeUrl: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-calibration-"));
  fake = new FakeOpenRouter();
  fakeUrl = await fake.start();
});
afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});

async function options(suiteDir: string, over: Partial<CalibrateOptions> = {}): Promise<CalibrateOptions> {
  return {
    suite: await loadSuite({ dir: suiteDir, devMode: true }),
    suiteDir,
    config: CONFIG,
    mode: "kalibrierung",
    fx: FX,
    apiKey: "sk-test-not-real",
    upstreamBaseUrl: fakeUrl,
    judgePrices: { "judge-a": PRICE, "judge-b": PRICE },
    graderRunner: new LocalGraderRunner(),
    outRoot: join(dir, "runs"),
    runner: { version: "0.0.0", commit: "c".repeat(40) },
    suiteCommit: "s".repeat(40),
    reconcileSleep: async () => {},
    ...over,
  };
}
const answer = (pts: Pts) => ({ kind: "json" as const, id: `g-${Math.random()}`, usage: usage(400, 200, 50), content: JSON.stringify(voteBody(pts)) });

describe("calibrate Ende-zu-Ende (simuliert)", () => {
  it("bewertet alle Artefakte je Wiederholung mit beiden Judges, auch deterministisch fehlerhafte, und schreibt Bericht", async () => {
    const suiteDir = await buildSuite(dir);
    // 7 Artefakte × 2 Wiederholungen × 2 Judges; Judge A gibt immer volle Punkte, Judge B trifft die Referenz
    const refs = Object.fromEntries(DEFAULT_ITEMS.map((i) => [i.id, i.ref!.pts]));
    for (const it of DEFAULT_ITEMS) for (let r = 0; r < 2; r++) fake.enqueue(answer(FULL), answer(refs[it.id]!));
    const res = await runCalibration(await options(suiteDir));
    expect(res.stop_reason).toBeNull();
    expect(res.started).toBe(true);
    expect(fake.completionCount).toBe(28);
    // Kein Kandidatenaufruf: nur Judge-Modelle
    const models = new Set(fake.requests.filter((r) => r.path.endsWith("/chat/completions")).map((r) => r.body.model));
    expect(models).toEqual(new Set(["familie-a/judge-a", "familie-b/judge-b"]));

    const rep = res.report;
    expect(rep.items.find((i) => i.item_id === "a1-f3")!.error).toBeNull();
    expect(rep.vote_checks.filter((v) => v.item_id === "a1-f3")).toHaveLength(4);
    const tuning = rep.groups.find((g) => g.subset === "tuning")!;
    const by = Object.fromEntries(tuning.raters.map((r) => [r.rater, r]));
    // a1-f1, a1-f2 je 2 Wiederholungen: Judge A lässt sie bestehen
    expect(by["judge-a"]).toMatchObject({ n: 12, false_pass: 4, false_fail: 0 });
    expect(by["judge-b"]).toMatchObject({ n: 12, false_pass: 0, false_fail: 0, mae_criterion: 0 });
    expect(rep.groups.find((g) => g.subset === "control")!.items).toBe(1);

    expect(rep.calls).toHaveLength(28);
    expect(rep.calls.every((c) => c.status === "settled" && c.input_tokens === 400 && c.reasoning_tokens === 50)).toBe(true);
    // Judge A mit Thinking: Deckel 50 % von 2000; Judge B thinking off: kein Deckel
    expect(rep.calls.find((c) => c.judge_id === "judge-a")).toMatchObject({ reasoning_cap: 1000, reasoning_within_cap: true });
    expect(rep.calls.find((c) => c.judge_id === "judge-b")).toMatchObject({ reasoning_cap: null, reasoning_within_cap: null });
    // Ohne Tabelleneintrag: Faktor der Konfiguration, hier null → vorläufig 1,5
    expect(rep.pair!.judges.map((j) => j.tokenizer_factor)).toEqual([
      { model: "familie-a/judge-a", factor: 1.5, source: "fallback" },
      { model: "familie-b/judge-b", factor: 1.5, source: "fallback" },
    ]);
    expect(rep.tokenizer_table_version).toBe(JUDGE_TOKENIZER_FACTORS.version);
    expect(rep.totals.cost_usd).toBeCloseTo(28 * (400e-6 + 200 * 4e-6));
    expect(rep.vote_checks.every((v) => v.validity === "valid" && v.evidence_found === 7)).toBe(true);

    // Beide Quellstände im Bericht (Konzept 12); bei --dev der Commit des Suite-Checkouts
    expect(rep.suite.commit).toBe("s".repeat(40));
    const md = await readFile(join(res.out_dir, "calibration.md"), "utf8");
    expect(md).toContain("keine Freigabe");
    expect(md).toContain(`(${"s".repeat(40)})`);
    expect(md).toContain("gemeinsame Abweichungen");
    const json = JSON.parse(await readFile(join(res.out_dir, "calibration.json"), "utf8"));
    expect(json.calibration_report_version).toBe(1);
    const lines = (await readFile(join(res.out_dir, "votes.jsonl"), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(14);
    // Kein Modellname, kein Preis im Judge-Prompt
    const prompt = JSON.stringify(fake.requests.find((r) => r.path.endsWith("/chat/completions"))!.body.messages);
    expect(prompt).not.toMatch(/familie-|judge-a|USD/);
    // 28 simulierte Judge-Aufrufe: lokal ~2 s, auf GitHub-Runnern über 5 s (CI-Lauf zu #23); eigenes Zeitlimit
  }, 30_000);

  it("volle Kalibrierung lehnt Referenzen ab, die nicht als geprüft markiert sind", async () => {
    const items = DEFAULT_ITEMS.map((i) => (i.id === "a1-g2" ? { ...i, ref: { ...i.ref!, reviewed: false } } : i));
    const res = await runCalibration(await options(await buildSuite(dir, items)));
    expect(res.started).toBe(false);
    expect(res.stop_reason).toMatch(/nicht als geprüft markiert: a1-g2/);
    expect(fake.completionCount).toBe(0);
  });

  it("volle Kalibrierung verlangt je 3 gute und 3 fehlerhafte Artefakte", async () => {
    const res = await runCalibration(await options(await buildSuite(dir, DEFAULT_ITEMS.filter((i) => i.id !== "a1-f2"))));
    expect(res.stop_reason).toMatch(/A1: 2 faulty-Artefakte, mindestens 3/);
    expect(fake.completionCount).toBe(0);
  });

  it("Worst Case über dem Kalibrierbudget: kein Aufruf", async () => {
    const res = await runCalibration(await options(await buildSuite(dir), { config: CalibrationConfig.parse({ ...CONFIG, budget_eur: 0.5 }) }));
    expect(res.stop_reason).toMatch(/Worst Case 0\.81 EUR über dem Kalibrierbudget 0\.50 EUR/);
    expect(fake.completionCount).toBe(0);
  });

  it("Prüfsumme einer Referenz weicht ab: kein Start", async () => {
    const suiteDir = await buildSuite(dir);
    await writeFile(join(suiteDir, "calibration", "a1-g1", "reference.json"), "{}");
    const res = await runCalibration(await options(suiteDir));
    expect(res.stop_reason).toMatch(/a1-g1: Prüfsumme der Referenz weicht ab/);
  });

  it("Vorprüfung: ohne Referenzen, eine Wiederholung, ungültige Antwort nach Wiederholung gültig", async () => {
    const items: FixtureItem[] = [{ id: "a1-g1", kind: "good" }, { id: "a1-f1", kind: "faulty" }];
    fake.enqueue(
      { kind: "json", id: "bad", usage: usage(400, 200), content: "kein JSON" }, answer(FULL), answer(FULL),
      answer(LOW), answer(LOW),
    );
    const res = await runCalibration(await options(await buildSuite(dir, items), { mode: "vorpruefung", itemIds: ["a1-g1", "a1-f1"] }));
    expect(res.stop_reason).toBeNull();
    expect(res.report.repeats).toBe(1);
    expect(fake.completionCount).toBe(5);
    expect(res.report.vote_checks.map((v) => v.validity)).toEqual(["valid_after_retry", "valid", "valid", "valid"]);
    expect(res.report.calls.filter((c) => c.judge_id === "judge-a" && c.item_id === "a1-g1").map((c) => c.attempt)).toEqual([1, 2]);
    expect(res.report.items.map((i) => i.reference)).toEqual(["none", "none"]);
    const md = await readFile(join(res.out_dir, "calibration.md"), "utf8");
    expect(md).toContain("# Vorprüfung der Judges");
    expect(md).toMatch(/\| judge-a \| 2 \| 1 \| 1 \| 0 \| 0 \| 14\/14 \|/);
  });

  it("Vorprüfung ohne --items braucht je 2 Artefakte aus A1 und A2", async () => {
    const res = await runCalibration(await options(await buildSuite(dir), { mode: "vorpruefung" }));
    expect(res.stop_reason).toMatch(/A2: nur 0 von 2 Artefakten/);
    expect(fake.completionCount).toBe(0);
  });

  it("Abrechnung über der Reservierung stoppt die Kalibrierung vor dem nächsten Artefakt", async () => {
    const items: FixtureItem[] = [{ id: "a1-g1", kind: "good" }, { id: "a1-g2", kind: "good" }];
    // Gemessene Kosten 5 USD liegen weit über der Reservierung
    fake.enqueue({ kind: "json", id: "teuer", usage: { ...usage(400, 200), cost: 5 }, content: JSON.stringify(voteBody(FULL)) }, answer(FULL));
    const res = await runCalibration(await options(await buildSuite(dir, items), { mode: "vorpruefung", itemIds: ["a1-g1", "a1-g2"], config: CalibrationConfig.parse({ ...CONFIG, budget_eur: 10 }) }));
    expect(res.stop_reason).toMatch(/Experiment gestoppt: Kosten über Reservierung/);
    expect(res.report.calls.length).toBeLessThanOrEqual(2);
  });
});

describe("gitCommit", () => {
  it("liefert Commit, +dirty bei verändertem Stand, sonst unbekannt", async () => {
    const repo = await mkdtemp(join(tmpdir(), "t01-git-"));
    try {
      expect(gitCommit(repo)).toBe("unbekannt");
      const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
      git("init", "-q");
      await writeFile(join(repo, "f.txt"), "a");
      git("add", "f.txt");
      git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "x");
      const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      expect(gitCommit(repo)).toBe(head);
      await writeFile(join(repo, "f.txt"), "b");
      expect(gitCommit(repo)).toBe(`${head}+dirty`);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
