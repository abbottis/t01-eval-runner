// Tokenizer-Faktor je Modell (Konzept 7.4 Punkt 2): Referenz im Kostenbuch, Judge-Faktor je Zugang, Auswertung offline.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Ledger, type RequestRow } from "../src/accounting/ledger.ts";
import { referenceInputTokens } from "../src/accounting/tokenizer.ts";
import { analyzeFactors, collectObservations } from "../src/accounting/tokenizer-calibration.ts";
import { JUDGE_TOKENIZER_FACTORS, judgeTokenizerFactor, MIN_TOKENIZER_FACTOR, recommendTokenizerFactor } from "../src/accounting/tokenizer-factors.ts";
import { parseRunArg, runTokenizerFactors } from "../src/cli/tokenizer-factors-run.ts";
import { createHarness, type Harness, MSG } from "./fakes/harness.ts";

let h: Harness | undefined;
const tmp: string[] = [];
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  for (const d of tmp.splice(0)) await rm(d, { recursive: true, force: true });
});

const REF = referenceInputTokens(MSG);
const json = (id: string, prompt: number) => ({ kind: "json" as const, id, usage: { prompt_tokens: prompt, completion_tokens: 2, total_tokens: prompt + 2 } });

/** Spalten der inkrementellen Schätzung (v0.1.3) wie in Kostenbüchern bis v0.1.2 */
const NO_ESTIMATE = {
  est_full: null, est_incremental: null, estimate_method: null, estimate_reason: null, base_request_id: null, base_input_tokens: null,
  base_output_tokens: null, new_ref_tokens: null, estimate_gate: null, underestimated_full: null, underestimated_incremental: null,
  reserved_output_tokens: null, output_over_limit: null, margin_tokens: null,
  // Antwortmerkmale (v0.4.0) wie in Kostenbüchern bis v0.3.5
  finish_reason: null, response_has_content: null, response_has_tool_call: null,
} as const;

function row(over: Partial<RequestRow>): RequestRow {
  return {
    request_id: "r", experiment_id: "e", run_id: "run", trial_id: "t", task_id: "A1", stage_id: null, role: "candidate", model: "m/a",
    status: "settled", est_input_tokens: 150, max_output_tokens: 10, reserved_nano: 1, generation_id: "g", input_tokens: 120, output_tokens: 2,
    reasoning_tokens: null, cached_input_tokens: null, cost_nano: 1, cost_source: "measured", input_underestimated: 0, reconcile_attempts: 0,
    error: null, dropped_params: null, ref_input_tokens: 100, tokenizer_factor: 1.5, tokenizer_offset: null, history_assistant: null, history_reasoning_details: null,
    response_reasoning_details: null, upstream_provider: null, ...NO_ESTIMATE, started_ms: 0, finished_ms: 1, ...over,
  };
}

describe("Empfehlung und Judge-Tabelle", () => {
  it("f = max(1,25; Verhältnis × 1,1), aufgerundet auf 0,01", () => {
    expect(recommendTokenizerFactor(0.9)).toBe(1.25);
    expect(recommendTokenizerFactor(1.88)).toBe(2.07);
    expect(recommendTokenizerFactor(1.2)).toBe(1.32);
    expect(recommendTokenizerFactor(1.0)).toBe(1.25);
  });

  it("Judge mit Tabelleneintrag bekommt ihn, sonst den Ausweichwert", () => {
    expect(judgeTokenizerFactor("j/x", 1.5, { "j/x": 1.8 })).toEqual({ model: "j/x", factor: 1.8, source: "table" });
    expect(judgeTokenizerFactor("j/y", 1.5, { "j/x": 1.8 })).toEqual({ model: "j/y", factor: 1.5, source: "fallback" });
  });

  it("Tabelle Version 2: Werte aus den Auswertungen 2026-11-25 und 2026-11-29, nie unter 1,25; unbekannte Judges vorläufig", () => {
    expect(JUDGE_TOKENIZER_FACTORS.version).toBe("2");
    expect(JUDGE_TOKENIZER_FACTORS.factors).toEqual({
      "openai/gpt-6.1-sol": 1.25,
      "google/gemini-3.8-flash": 1.28,
      "qwen/qwen4-max": 1.25,
      "google/gemini-4-hydrogen": 1.26,
    });
    for (const f of Object.values(JUDGE_TOKENIZER_FACTORS.factors)) expect(f).toBeGreaterThanOrEqual(MIN_TOKENIZER_FACTOR);
    expect(judgeTokenizerFactor("qwen/qwen4-max", 1.5)).toMatchObject({ factor: 1.25, source: "table" });
    expect(judgeTokenizerFactor("example/unbekannt", 1.5)).toMatchObject({ factor: 1.5, source: "fallback" });
  });
});

describe("Referenz und Faktor im Kostenbuch", () => {
  it("speichert Referenz und Faktor je Request; ein Judge-Zugang nutzt seinen eigenen Faktor", async () => {
    h = await createHarness({ tokenizerFactor: 1.5 });
    const cand = h.addTrial();
    const judge = h.addTrial({ role: "judge", model: "j/x", tokenizerFactor: 2 });
    h.fake.enqueue(json("g-c", 10), json("g-j", 10));
    await h.chat(cand, { ...MSG, max_tokens: 20 });
    await h.chat(judge, { ...MSG, max_tokens: 20 });
    const [c, j] = h.ledger.listRequests(h.experimentId).sort((a, b) => a.role.localeCompare(b.role));
    expect(c).toMatchObject({ role: "candidate", ref_input_tokens: REF, tokenizer_factor: 1.5, est_input_tokens: Math.ceil(REF * 1.5) });
    expect(j).toMatchObject({ role: "judge", ref_input_tokens: REF, tokenizer_factor: 2, est_input_tokens: Math.ceil(REF * 2) });
  });

  it("ein Kostenbuch ohne die neuen Spalten wird ergänzt und bleibt lesbar", async () => {
    const dir = await mkdtemp(join(tmpdir(), "t01-ledger-ref-"));
    tmp.push(dir);
    const path = join(dir, "ledger.sqlite");
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE requests (request_id TEXT PRIMARY KEY, experiment_id TEXT NOT NULL, run_id TEXT NOT NULL, trial_id TEXT NOT NULL, task_id TEXT NOT NULL,
      stage_id TEXT, role TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, est_input_tokens INTEGER NOT NULL, max_output_tokens INTEGER NOT NULL,
      reserved_nano INTEGER NOT NULL, generation_id TEXT, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cached_input_tokens INTEGER,
      cost_nano INTEGER, cost_source TEXT NOT NULL DEFAULT 'pending', input_underestimated INTEGER NOT NULL DEFAULT 0, reconcile_attempts INTEGER NOT NULL DEFAULT 0,
      raw_usage TEXT, error TEXT, dropped_params TEXT, started_ms INTEGER NOT NULL, finished_ms INTEGER);
      INSERT INTO requests (request_id, experiment_id, run_id, trial_id, task_id, role, model, status, est_input_tokens, max_output_tokens, reserved_nano, started_ms)
      VALUES ('r1', 'alt', 'run', 't', 'A1', 'candidate', 'm/a', 'settled', 150, 10, 1, 0);`);
    db.close();
    const ledger = new Ledger(path);
    expect(ledger.getRequest("r1")).toMatchObject({ ref_input_tokens: null, tokenizer_factor: null, tokenizer_offset: null });
    ledger.close();
  });
});

describe("Auswertung je Modell", () => {
  it("nimmt das größte Verhältnis, trennt Modelle und zählt Unterschätzungen", () => {
    const a = analyzeFactors([
      {
        label: "lauf-1",
        rows: [
          row({ request_id: "a1", input_tokens: 120 }),
          row({ request_id: "a2", input_tokens: 140 }),
          row({ request_id: "a3", input_tokens: 160, est_input_tokens: 150 }),
          row({ request_id: "j1", role: "judge", model: "j/x", input_tokens: 110 }),
        ],
      },
    ]);
    expect(a.models.map((m) => m.model)).toEqual(["j/x", "m/a"]);
    const m = a.models.find((x) => x.model === "m/a")!;
    expect(m).toMatchObject({ requests: 3, max_ratio: 1.6, median_ratio: 1.4, underestimated: 1, recommended: 1.76, max_request: { request_id: "a3" }, derived_only: false });
    expect(a.models[0]).toMatchObject({ roles: ["judge"], recommended: 1.25 });
  });

  it("ältere Kostenbücher: Referenz aus Schätzung und angegebenem Faktor; ohne Faktor übersprungen", () => {
    const rows = [row({ ref_input_tokens: null, tokenizer_factor: null, est_input_tokens: 250, input_tokens: 200 })];
    const derived = collectObservations({ label: "alt", rows, factorUsed: 2.5 });
    expect(derived.observations[0]).toMatchObject({ reference: 100, ratio: 2, factor_used: 2.5, reference_source: "derived" });
    const none = collectObservations({ label: "alt", rows });
    expect(none.observations).toHaveLength(0);
    expect(none.skipped[0]!.reason).toContain("@<faktor>");
  });

  it("mit Aufschlag (v0.1.2): Verhältnis (nativ − Aufschlag) / Referenz nur für Kandidaten", () => {
    const rows = [
      row({ request_id: "k", ref_input_tokens: 1247, input_tokens: 2282, est_input_tokens: 2519, tokenizer_factor: 2.02 }),
      row({ request_id: "g", ref_input_tokens: 44558, input_tokens: 21835, est_input_tokens: 90008, tokenizer_factor: 2.02 }),
      row({ request_id: "j", role: "judge", model: "j/x", ref_input_tokens: 1000, input_tokens: 1100, tokenizer_factor: 1.25, est_input_tokens: 1250 }),
    ];
    const plain = analyzeFactors([{ label: "l", rows }]);
    expect(plain.models.find((m) => m.model === "m/a")).toMatchObject({ offset: 0, recommended: 2.02 });
    const a = analyzeFactors([{ label: "l", rows }], 1000);
    const cand = a.models.find((m) => m.model === "m/a")!;
    expect(cand.max_ratio).toBeCloseTo(1282 / 1247, 9);
    expect(cand).toMatchObject({ offset: 1000, recommended: 1.25, underestimated: 0 });
    expect(a.models.find((m) => m.model === "j/x")).toMatchObject({ offset: 0, max_ratio: 1.1 });
    expect(a.formula).toContain("(nativ − 1000) / Referenz bei Kandidaten");
  });

  it("Unterschätzung berücksichtigt den im Lauf verwendeten Aufschlag", () => {
    const rows = [row({ ref_input_tokens: 1247, input_tokens: 2282, est_input_tokens: 2559, tokenizer_factor: 1.25, tokenizer_offset: 1000 })];
    expect(analyzeFactors([{ label: "l", rows }]).models[0]).toMatchObject({ underestimated: 0 });
    const ohne = [row({ ref_input_tokens: 1247, input_tokens: 2282, est_input_tokens: 1559, tokenizer_factor: 1.25, tokenizer_offset: 0 })];
    expect(analyzeFactors([{ label: "l", rows: ohne }]).models[0]).toMatchObject({ underestimated: 1 });
  });

  it("ignoriert offene, abgelehnte und Requests ohne native Tokens", () => {
    const c = collectObservations({
      label: "l",
      rows: [row({ status: "pending" }), row({ cost_source: "rejected" }), row({ input_tokens: null }), row({ input_tokens: 0 })],
    });
    expect(c.observations).toHaveLength(0);
    expect(c.skipped.reduce((s, x) => s + x.requests, 0)).toBe(4);
  });
});

describe("npm run tokenizer-factors", () => {
  it("parst --run mit optionalem @faktor", () => {
    expect(parseRunArg("runs/screen-x")).toEqual({ dir: "runs/screen-x" });
    expect(parseRunArg("runs/screen-x@2,5")).toEqual({ dir: "runs/screen-x", factor: 2.5 });
    expect(parseRunArg("runs/x@abc")).toContain("ungültiger Faktor");
  });

  it("schreibt JSON und Markdown je Modell und lässt das Kostenbuch unverändert", async () => {
    h = await createHarness({ tokenizerFactor: 1.5 });
    const cand = h.addTrial();
    const judge = h.addTrial({ role: "judge", model: "j/x", tokenizerFactor: 2 });
    const nativeJudge = Math.floor(REF * 1.8);
    h.fake.enqueue(json("g-c", REF), json("g-j", nativeJudge));
    await h.chat(cand, { ...MSG, max_tokens: 20 });
    await h.chat(judge, { ...MSG, max_tokens: 20 });
    const hashLedger = async () => {
      const hash = createHash("sha256").update(await readFile(h!.ledgerPath));
      hash.update(await readFile(`${h!.ledgerPath}-wal`).catch(() => Buffer.alloc(0)));
      return hash.digest("hex");
    };
    const before = await hashLedger();
    const out = await mkdtemp(join(tmpdir(), "t01-factors-out-"));
    tmp.push(out);
    const logs: string[] = [];
    const code = await runTokenizerFactors(["--run", h.dir, "--out", out], { log: (s) => logs.push(s), err: (s) => logs.push(s) });
    expect(code).toBe(0);
    const res = JSON.parse(await readFile(join(out, "tokenizer-factors.json"), "utf8"));
    const judgeModel = res.models.find((m: { model: string }) => m.model === "j/x");
    expect(judgeModel).toMatchObject({ requests: 1, roles: ["judge"], recommended: recommendTokenizerFactor(nativeJudge / REF), factor_used: { min: 2, max: 2 } });
    expect(res.models.find((m: { model: string }) => m.model === "author/model-a")).toMatchObject({ max_ratio: 1, recommended: 1.25 });
    const md = await readFile(join(out, "tokenizer-factors.md"), "utf8");
    expect(md).toContain("| j/x | judge | 1 |");
    expect(JSON.parse(logs[0]!).models).toHaveLength(2);
    expect(await hashLedger()).toBe(before);
  });

  it("--offset rechnet die Kandidatenempfehlung mit Aufschlag und weist ihn aus", async () => {
    h = await createHarness({ tokenizerFactor: 3 });
    const cand = h.addTrial();
    h.fake.enqueue(json("g-c", REF + 1000));
    await h.chat(cand, { ...MSG, max_tokens: 20 });
    const out = await mkdtemp(join(tmpdir(), "t01-factors-off-"));
    tmp.push(out);
    const logs: string[] = [];
    expect(await runTokenizerFactors(["--run", h.dir, "--offset", "1000", "--out", out], { log: (s) => logs.push(s), err: (s) => logs.push(s) })).toBe(0);
    const res = JSON.parse(await readFile(join(out, "tokenizer-factors.json"), "utf8"));
    expect(res.models[0]).toMatchObject({ offset: 1000, max_ratio: 1, recommended: 1.25 });
    expect(await readFile(join(out, "tokenizer-factors.md"), "utf8")).toContain("tokenizer_offset");
    expect(JSON.parse(logs[0]!).models[0]).toMatchObject({ offset: 1000, recommended: 1.25 });
    const errs: string[] = [];
    expect(await runTokenizerFactors(["--run", h.dir, "--offset", "1,5"], { err: (s) => errs.push(s) })).toBe(2);
    expect(errs[0]).toContain("ungültiger Aufschlag");
  });

  it("ohne --run oder ohne Kostenbuch: Fehlercode 2", async () => {
    const errs: string[] = [];
    expect(await runTokenizerFactors([], { err: (s) => errs.push(s) })).toBe(2);
    expect(await runTokenizerFactors(["--run", "/nicht/vorhanden"], { err: (s) => errs.push(s) })).toBe(2);
    expect(errs[1]).toContain("kein Kostenbuch");
  });
});
