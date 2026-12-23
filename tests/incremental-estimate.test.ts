// Schattenbetrieb der inkrementellen Inputschätzung (v0.1.3, Plan etappe-d-screens/plan-runner-v0-1-3-schattenbetrieb.md).
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type BaseRow, CONTINUATION_MARGIN_TOKENS, canonicalJson, fieldsHash, messageHashes, planIncremental } from "../src/accounting/incremental-estimate.ts";
import { Ledger } from "../src/accounting/ledger.ts";
import { estimateFromReference, referenceInputTokens } from "../src/accounting/tokenizer.ts";
import { reservationNano } from "../src/accounting/usage.ts";
import { runEval } from "../src/cli/eval-run.ts";
import { runEstimateReport } from "../src/cli/estimate-report-run.ts";
import type { TrialRecord } from "../src/controller/screen.ts";
import { buildDataset } from "../src/reporting/dataset.ts";
import { inputEstimateText, tableRow } from "../src/reporting/document.ts";
import { limitStopDetail, verifyDecisions } from "../src/reporting/estimate-comparison.ts";
import { buildReport, renderMarkdown, renderRejectionsCsv, renderRequestsCsv, type RunManifest, type TokenizerManifest } from "../src/reporting/report.ts";
import { createPiTrialSession } from "../src/pi/trial-session.ts";
import { FakeExecutor } from "./fakes/fake-executor.ts";
import { createHarness, type Harness, TEST_PRICE } from "./fakes/harness.ts";
import { fixtureManifest } from "./fakes/report-fixture.ts";

const SYS = { role: "system", content: "Du bist ein Agent mit Werkzeugen." };
const USER = { role: "user", content: "Lies die Datei a.txt und fasse sie zusammen." };
// Verschlüsseltes Reasoning im Verlauf bläht die Referenz auf (Befund Grok 2026-12-06)
const ASSIST = {
  role: "assistant",
  content: null,
  tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
  reasoning_details: [{ type: "reasoning.encrypted", data: "Zm9vYmFy".repeat(400) }],
};
const TOOL = { role: "tool", tool_call_id: "c1", content: "Inhalt der Datei a.txt: drei Zeilen Text." };
const TOOLS = [{ type: "function", function: { name: "read", description: "Datei lesen", parameters: { type: "object", properties: { path: { type: "string" } } } } }];

const FIRST = { messages: [SYS, USER], tools: TOOLS, max_tokens: 50 };
const SECOND = { messages: [SYS, USER, ASSIST, TOOL], tools: TOOLS, max_tokens: 50 };
const NEW_REF = referenceInputTokens({ messages: [TOOL] });
const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
const json = (id: string, p: number, c: number) => ({ kind: "json" as const, id, usage: usage(p, c) });
const fullEst = (body: { messages: unknown[]; tools?: unknown[] }, f = 1.5, offset = 0) => estimateFromReference(referenceInputTokens(body), f, offset);
const INCR = 100 + 20 + Math.ceil(NEW_REF * 1.5) + CONTINUATION_MARGIN_TOKENS;

const harnesses: Harness[] = [];
const tmp: string[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.cleanup();
  for (const d of tmp.splice(0)) await rm(d, { recursive: true, force: true });
});
async function harness(opts: Parameters<typeof createHarness>[0] = {}) {
  const h = await createHarness(opts);
  harnesses.push(h);
  return h;
}
const rows = (h: Harness) => h.ledger.listRequests(h.experimentId);

describe("Bausteine", () => {
  it("kanonisches JSON ist unabhängig von der Schlüsselreihenfolge", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe(canonicalJson({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }));
    expect(messageHashes({ messages: [{ role: "user", content: "x" }] })).toEqual(messageHashes({ messages: [{ content: "x", role: "user" }] }));
    expect(fieldsHash({ tools: TOOLS })).not.toBe(fieldsHash({ tools: [] }));
  });

  it("speichert nur Hashes, keine Inhalte", () => {
    const hashes = messageHashes(SECOND);
    expect(hashes).toHaveLength(4);
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it("Rückfallgründe der reinen Prüfung", () => {
    const settled = (): BaseRow => ({ status: "settled", cost_source: "measured", input_tokens: 100, output_tokens: 20 });
    const prev = { request_id: "r1", message_hashes: messageHashes(FIRST), fields_hash: fieldsHash(FIRST) };
    const plan = (body: Record<string, unknown>, base = settled) => planIncremental(prev, body, messageHashes(body), fieldsHash(body), base);
    expect(planIncremental(undefined, SECOND, messageHashes(SECOND), fieldsHash(SECOND), settled).reason).toBe("first");
    expect(plan(SECOND)).toMatchObject({ reason: "continuation", base_request_id: "r1", base_input_tokens: 100, base_output_tokens: 20, new_ref_tokens: NEW_REF });
    expect(plan({ ...SECOND, messages: [USER, ASSIST, TOOL] }).reason).toBe("prefix_mismatch");
    expect(plan({ ...SECOND, messages: [SYS, { ...USER, content: "anders" }, ASSIST, TOOL] }).reason).toBe("prefix_mismatch");
    expect(plan({ ...SECOND, messages: [SYS, USER, { role: "user", content: "weiter" }] }).reason).toBe("no_assistant");
    expect(plan({ ...SECOND, messages: [SYS, USER] }).reason).toBe("no_assistant");
    expect(plan({ ...SECOND, tools: [] }).reason).toBe("fields_changed");
    expect(plan({ ...SECOND, tool_choice: "required" }).reason).toBe("fields_changed");
    expect(plan(SECOND, () => ({ status: "pending", cost_source: "pending", input_tokens: null, output_tokens: null })).reason).toBe("previous_unsettled");
    expect(plan(SECOND, () => ({ status: "settled", cost_source: "rejected", input_tokens: 0, output_tokens: 0 })).reason).toBe("previous_unsettled");
  });
});

describe("Proxy (ab v0.2.0 entscheidet die inkrementelle Schätzung)", () => {
  it("erkennt die Fortsetzung, protokolliert beide Schätzungen, entscheidet mit der inkrementellen samt Zuschlag", async () => {
    const h = await harness();
    const token = h.addTrial();
    h.fake.enqueue(json("g1", 100, 20), json("g2", 150, 5));
    expect((await h.chat(token, FIRST)).status).toBe(200);
    expect((await h.chat(token, SECOND)).status).toBe(200);
    const [a, b] = rows(h);
    expect(a).toMatchObject({ estimate_method: "full", estimate_reason: "first", est_full: fullEst(FIRST), est_incremental: fullEst(FIRST), est_input_tokens: fullEst(FIRST), estimate_gate: "incremental", margin_tokens: 0, base_request_id: null });
    expect(b).toMatchObject({
      estimate_method: "incremental",
      estimate_reason: "continuation",
      base_request_id: a!.request_id,
      base_input_tokens: 100,
      base_output_tokens: 20,
      new_ref_tokens: NEW_REF,
      est_full: fullEst(SECOND),
      est_incremental: INCR,
      est_input_tokens: INCR,
      margin_tokens: CONTINUATION_MARGIN_TOKENS,
      estimate_gate: "incremental",
      underestimated_full: 0,
      underestimated_incremental: 0,
    });
    // Der Verlauf mit Reasoning macht die volle Schätzung deutlich teurer als die inkrementelle
    expect(b!.est_full!).toBeGreaterThan(INCR * 3);
  });

  it.each([
    ["gekürzter Verlauf", { ...SECOND, messages: [USER, ASSIST, TOOL] }, "prefix_mismatch"],
    ["geänderte Nachricht", { ...SECOND, messages: [SYS, { ...USER, content: "Lies b.txt." }, ASSIST, TOOL] }, "prefix_mismatch"],
    ["geänderte Tools", { ...SECOND, tools: [...TOOLS, { type: "function", function: { name: "write" } }] }, "fields_changed"],
    ["keine Assistant-Nachricht", { ...SECOND, messages: [SYS, USER, { role: "user", content: "Und?" }] }, "no_assistant"],
  ])("Rückfall auf die volle Schätzung: %s", async (_label, body, reason) => {
    const h = await harness();
    const token = h.addTrial();
    h.fake.enqueue(json("g1", 100, 20), json("g2", 150, 5));
    await h.chat(token, FIRST);
    await h.chat(token, body);
    const b = rows(h)[1]!;
    expect(b).toMatchObject({ estimate_method: "full", estimate_reason: reason, base_request_id: null, new_ref_tokens: null });
    expect(b.est_incremental).toBe(b.est_full);
    // Rückfall: volle Schätzung, kein Zuschlag
    expect(b).toMatchObject({ margin_tokens: 0, est_input_tokens: b.est_full });
  });

  it("vorheriger Request offen (Antwort ohne Usage): Rückfall", async () => {
    const h = await harness();
    const token = h.addTrial();
    h.fake.enqueue({ kind: "json", id: "g1", usage: null }, json("g2", 150, 5));
    await h.chat(token, FIRST);
    await h.chat(token, SECOND);
    expect(rows(h)[1]).toMatchObject({ estimate_method: "full", estimate_reason: "previous_unsettled" });
  });

  it("Streaming ohne Usage: nächster Request fällt auf die volle Schätzung zurück", async () => {
    const h = await harness();
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream", id: "g1", usage: null, content: ["ok"] }, json("g2", 150, 5));
    await (await h.chat(token, { ...FIRST, stream: true })).text();
    await h.chat(token, SECOND);
    const [a, b] = rows(h);
    expect(a!.status).toBe("pending");
    expect(b).toMatchObject({ estimate_method: "full", estimate_reason: "previous_unsettled" });
  });

  it("A1: Stufenwechsel beginnt eine neue Unterhaltung, gleiche Stufe setzt fort", async () => {
    const h = await harness();
    const token = h.addTrial({ max_requests: 6 });
    h.fake.enqueue(json("g1", 100, 20), json("g2", 150, 5), json("g3", 100, 20), json("g4", 150, 5));
    await h.chat(token, FIRST, { "x-t01-stage-id": "recherche" });
    await h.chat(token, SECOND, { "x-t01-stage-id": "entwurf" });
    await h.chat(token, FIRST, { "x-t01-stage-id": "pruefung" });
    await h.chat(token, SECOND, { "x-t01-stage-id": "pruefung" });
    expect(rows(h).map((r) => [r.stage_id, r.estimate_reason])).toEqual([
      ["recherche", "first"],
      ["entwurf", "first"],
      ["pruefung", "first"],
      ["pruefung", "continuation"],
    ]);
  });

  it("erster Request wie v0.1.2 (volle Schätzung mit Aufschlag), Fortsetzung ohne Aufschlag; volle Schätzung entscheidet nicht mehr", async () => {
    for (const offset of [0, 1000]) {
      const h = await harness({ tokenizerFactor: 1.25, tokenizerOffset: offset });
      const token = h.addTrial();
      h.fake.enqueue(json("g1", 100, 20), json("g2", 150, 5));
      await h.chat(token, FIRST);
      await h.chat(token, SECOND);
      const [a, b] = rows(h);
      const v012 = estimateFromReference(referenceInputTokens(FIRST), 1.25, offset);
      expect(a!.est_input_tokens).toBe(v012);
      expect(a!.reserved_nano).toBe(reservationNano(v012, 50, TEST_PRICE));
      const incr = 100 + 20 + Math.ceil(NEW_REF * 1.25) + CONTINUATION_MARGIN_TOKENS;
      expect(b).toMatchObject({ est_input_tokens: incr, est_full: estimateFromReference(referenceInputTokens(SECOND), 1.25, offset) });
      expect(b!.reserved_nano).toBe(reservationNano(incr, 50, TEST_PRICE));
      // Limit zwischen inkrementeller und voller Schätzung: v0.1.x lehnte ab, v0.2.0 lässt zu
      const t2 = h.addTrial({ max_input_tokens: 100 + fullEst(SECOND, 1.25, offset) - 1 });
      h.fake.enqueue(json("g3", 100, 20), json("g4", 150, 5));
      await h.chat(t2, FIRST);
      expect((await h.chat(t2, SECOND)).status).toBe(200);
      // Grenze knapp unter nativ verbraucht + inkrementeller Schätzung: abgelehnt
      const t3 = h.addTrial({ max_input_tokens: 100 + incr - 1 });
      h.fake.enqueue(json("g5", 100, 20));
      await h.chat(t3, FIRST);
      const res = await h.chat(t3, SECOND);
      expect(res.status).toBe(403);
      expect((await res.json()).error.code).toBe("input_limit");
    }
  });
});

describe("Pi als Client", () => {
  it("schickt den Verlauf unverändert zurück: Folge-Requests werden als Fortsetzung erkannt", async () => {
    const h = await harness();
    const token = h.addTrial({ max_output_tokens: 16_000 });
    const ex = new FakeExecutor((cmd) => (cmd === "cat daten.txt" ? { output: "42\n", exitCode: 0 } : { output: "?", exitCode: 1 }));
    const rd = [{ type: "reasoning.encrypted", data: "Zm9v".repeat(300), id: "rs_1", format: "xai-responses-v1", index: 0 }];
    h.fake.enqueue(
      { kind: "stream", id: "g1", usage: usage(300, 20), reasoningDetails: rd, toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: "cat daten.txt" }) }] },
      { kind: "stream", id: "g2", usage: usage(400, 20), reasoningDetails: rd, toolCalls: [{ id: "call_2", name: "bash", arguments: JSON.stringify({ command: "cat daten.txt" }) }] },
      { kind: "stream", id: "g3", usage: usage(500, 10), content: ["Fertig: 42"] },
    );
    const pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: ex, systemPrompt: "x", thinkingLevel: "medium", model: { reasoning: true } });
    await pi.session.prompt("Lies daten.txt zweimal.");
    await pi.dispose();
    const r = rows(h);
    expect(r.map((x) => x.estimate_reason)).toEqual(["first", "continuation", "continuation"]);
    expect(r[1]).toMatchObject({ base_input_tokens: 300, base_output_tokens: 20 });
    expect(r[2]).toMatchObject({ base_input_tokens: 400, base_output_tokens: 20 });
    // Der Verlauf trägt reasoning_details zurück (Abnahmetest 37)
    expect(r[1]!.history_reasoning_details).toBe(1);
  });
});

describe("Stopp und CLI (v0.2.0)", () => {
  it("Stopp bei konstruierter Unterschätzung der entscheidenden Schätzung", async () => {
    const h = await harness();
    const token = h.addTrial();
    h.fake.enqueue(json("g1", 100, 20), json("g2", INCR + 1, 5));
    await h.chat(token, FIRST);
    await h.chat(token, SECOND);
    expect(rows(h)[1]).toMatchObject({ input_underestimated: 1, underestimated_incremental: 1, underestimated_full: 0 });
    expect(h.ledger.getExperiment(h.experimentId)!.halted_reason).toMatch(/Inputschätzung unterschritten/);
  });

  it("der Zuschlag fängt eine Unterschätzung bis 256 Token ab", async () => {
    const h = await harness();
    const token = h.addTrial();
    h.fake.enqueue(json("g1", 100, 20), json("g2", INCR, 5));
    await h.chat(token, FIRST);
    await h.chat(token, SECOND);
    expect(rows(h)[1]).toMatchObject({ input_underestimated: 0, underestimated_incremental: 0 });
    expect(h.ledger.getExperiment(h.experimentId)!.halted_reason).toBeNull();
  });

  it("CLI: --estimate-gate wird mit Hinweis abgelehnt, in jedem Modus", async () => {
    const base = ["--profile", "nicht-vorhanden", "--suite", "s", "--fx-eur-per-usd", "0.9", "--fx-source", "test"];
    const errs: string[] = [];
    const err = (s: string) => errs.push(s);
    expect(await runEval([...base, "--lock", "l.json", "--estimate-gate", "full"], { err })).toBe(64);
    expect(await runEval([...base, "--dev", "--estimate-gate", "incremental"], { err })).toBe(64);
    expect(errs).toHaveLength(2);
    for (const e of errs) expect(e).toMatch(/entfällt ab Runner v0\.2\.0/);
    errs.length = 0;
    expect(await runEval([...base, "--dev"], { err })).toBe(64);
    expect(errs[0]).toMatch(/Profil nicht gefunden/);
  });
});

describe("Abgelehnte Reservierungen und Bericht", () => {
  async function inputLimitRun() {
    const h = await harness();
    // Grenze knapp unter nativ verbraucht + entscheidender (inkrementeller) Schätzung
    const max = 100 + INCR - 1;
    const token = h.addTrial({ trial_id: "run-test-A2", max_input_tokens: max });
    h.fake.enqueue(json("g1", 100, 20));
    await h.chat(token, FIRST);
    expect((await h.chat(token, SECOND)).status).toBe(403);
    return { h, max };
  }

  it("landet mit allen Werten in rejections", async () => {
    const { h, max } = await inputLimitRun();
    const [x] = h.ledger.listRejections(h.experimentId);
    expect(x).toMatchObject({
      trial_id: "run-test-A2",
      task_id: "A2",
      role: "candidate",
      code: "input_limit",
      est_input_tokens: INCR,
      est_full: fullEst(SECOND),
      est_incremental: INCR,
      estimate_reason: "continuation",
      estimate_gate: "incremental",
      margin_tokens: CONTINUATION_MARGIN_TOKENS,
      base_input_tokens: 100,
      base_output_tokens: 20,
      used_requests: 1,
      open_requests: 0,
      used_input_tokens: 100,
      used_input_native: 100,
      max_input_tokens: max,
      requested_output_tokens: 50,
    });
    expect(rows(h)).toHaveLength(1);
  });

  it("Ablehnung vor der Reservierung (Outputrahmen ausgeschöpft) wird ebenfalls erfasst", async () => {
    const h = await harness();
    const token = h.addTrial({ max_output_tokens: 50 });
    h.fake.enqueue(json("g1", 100, 50));
    await h.chat(token, FIRST);
    expect((await h.chat(token, SECOND)).status).toBe(403);
    const [x] = h.ledger.listRejections(h.experimentId);
    expect(x).toMatchObject({ code: "output_limit", requested_output_tokens: 0, used_output_tokens: 50, max_output_tokens: 50 });
    expect(limitStopDetail(x!)).toBe("Output 50 von 50 verbraucht oder reserviert, nächster Request verlangt 0");
  });

  it("Bericht zeigt die Begründung in der Trialzeile und den Schätzvergleich im Betreiberteil", async () => {
    const { h, max } = await inputLimitRun();
    const report = buildReport(h.ledger, h.experimentId, fixtureManifest(), { "run-test-A2": "limit_stopped" });
    const trial = report.trials.find((t) => t.trial_id === "run-test-A2")!;
    expect(trial.limit_stop?.code).toBe("input_limit");
    const detail = limitStopDetail(trial.limit_stop!)!;
    const de = (n: number) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
    expect(detail).toBe(`nativ 100 von ${de(max)} Input verbraucht, nächster Request geschätzt ${de(INCR)}, Methode inkrementell`);

    const rec: TrialRecord = { task_id: "A2", title: "Marketingdaten", area: "knowledge_work", trial_id: "run-test-A2", status: "limit_stopped", reason: "input_limit", started_at: null, finished_at: null, elapsed_ms: null, grade: null };
    const ds = buildDataset([rec], report, null, new Map());
    expect(ds.rows[0]!.limit_detail).toBe(detail);
    expect(tableRow(ds.rows[0]!)[1]).toBe(`abgebrochen (input_limit: ${detail})`);

    const md = renderMarkdown(report);
    expect(md).toContain("## Schätzvergleich");
    expect(md).toMatch(/\| run-test-A2 \| A2 \| – \| incremental \| .+ \| abgelehnt \|/);
    expect(md).toMatch(/Nachrechnung der Limitentscheidungen: 2 geprüft, 2 gleich, 0 abweichend/);
    expect(report.estimate_comparison.checks.failed).toBe(0);
  });

  it("CSV: neue Spalten in requests.csv, eigene rejections.csv", async () => {
    const { h } = await inputLimitRun();
    const report = buildReport(h.ledger, h.experimentId, {} as RunManifest, {});
    expect(renderRequestsCsv(report).split("\n")[0]).toContain(
      "est_full,est_incremental,estimate_method,estimate_reason,base_request_id,base_input_tokens,base_output_tokens,new_ref_tokens,estimate_gate,underestimated_full,underestimated_incremental,margin_tokens,reserved_output_tokens,output_over_limit",
    );
    const rej = renderRejectionsCsv(report).trim().split("\n");
    expect(rej).toHaveLength(2);
    expect(rej[1]).toContain(",input_limit,");
  });

  it("Nachrechnung erkennt manipulierte Werte", async () => {
    const { h } = await inputLimitRun();
    const reqs = rows(h);
    const rej = h.ledger.listRejections(h.experimentId);
    const trials = h.ledger.listTrials(h.experimentId);
    expect(verifyDecisions(reqs, rej, trials).every((c) => c.result === "ok")).toBe(true);
    const tampered = verifyDecisions(reqs, [{ ...rej[0]!, base_input_tokens: 90 }], trials);
    expect(tampered.find((c) => c.kind === "rejection")).toMatchObject({ result: "failed" });
    const tooLow = verifyDecisions(reqs, [{ ...rej[0]!, est_input_tokens: 10, est_full: 10 }], trials);
    expect(tooLow.find((c) => c.kind === "rejection")!.problems.join(" ")).toMatch(/begründen input_limit nicht/);
  });
});

describe("Zeile Inputschätzung", () => {
  const t = (over: Partial<TokenizerManifest>): TokenizerManifest => ({ candidate: { model: "m", factor: 1.25, offset: 0, provisional: false }, judges: [], judge_table_version: "1", ...over });
  it("ohne v0.1.3-Felder unverändert", () => {
    expect(inputEstimateText(t({}))).toBe("Referenz × 1,25; eine Unterschätzung stoppt das Experiment");
  });
  it("Schattenbetrieb und Prüfmodus", () => {
    expect(inputEstimateText(t({ estimate_gate: "full", incremental_shadow: true }))).toMatch(/Schattenbetrieb/);
    const dev = inputEstimateText(t({ estimate_gate: "incremental", incremental_shadow: true }));
    expect(dev).toMatch(/^Prüfmodus, nicht veröffentlichbar: entscheidend ist die inkrementelle Schätzung/);
  });
  it("ab v0.2.0: eine Regel mit Fundstelle und Zuschlag, kein Prüfmodus", () => {
    const v020 = inputEstimateText(t({ estimate_gate: "incremental", estimate_rule: "Konzept 1.5, 7.4 Punkt 2", continuation_margin: 256, candidate: { model: "m", factor: 1.25, offset: 1000, provisional: false } }));
    expect(v020).toBe(
      "Konzept 1.5, 7.4 Punkt 2: Setzt ein Request die Unterhaltung fort, gilt nativer Input und Output des vorherigen Requests + Referenz der neuen Nachrichten × 1,25 + 256 Token Sicherheitszuschlag; sonst Referenz × 1,25 + 1.000 Token je Request (Aufschlag). Dieselbe Schätzung gilt für Reservierung und Inputgrenze; eine Unterschätzung der entscheidenden Schätzung stoppt das Experiment",
    );
    expect(v020).not.toMatch(/Prüfmodus/);
  });
});

describe("Kostenbuch-Migration und estimate-report", () => {
  it("ein Kostenbuch von v0.1.2 wird um Spalten und Tabelle ergänzt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "t01-ledger-v012-"));
    tmp.push(dir);
    const path = join(dir, "ledger.sqlite");
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE requests (request_id TEXT PRIMARY KEY, experiment_id TEXT NOT NULL, run_id TEXT NOT NULL, trial_id TEXT NOT NULL, task_id TEXT NOT NULL,
      stage_id TEXT, role TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, est_input_tokens INTEGER NOT NULL, max_output_tokens INTEGER NOT NULL,
      reserved_nano INTEGER NOT NULL, generation_id TEXT, input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER, cached_input_tokens INTEGER,
      cost_nano INTEGER, cost_source TEXT NOT NULL DEFAULT 'pending', input_underestimated INTEGER NOT NULL DEFAULT 0, reconcile_attempts INTEGER NOT NULL DEFAULT 0,
      raw_usage TEXT, error TEXT, dropped_params TEXT, ref_input_tokens INTEGER, tokenizer_factor REAL, tokenizer_offset INTEGER, started_ms INTEGER NOT NULL, finished_ms INTEGER);
      INSERT INTO requests (request_id, experiment_id, run_id, trial_id, task_id, role, model, status, est_input_tokens, max_output_tokens, reserved_nano, started_ms)
      VALUES ('r1', 'alt', 'run', 't', 'A1', 'candidate', 'm/a', 'settled', 150, 10, 1, 0);`);
    db.close();
    const ledger = new Ledger(path);
    expect(ledger.getRequest("r1")).toMatchObject({ est_full: null, est_incremental: null, estimate_method: null, estimate_gate: null, underestimated_incremental: null, reserved_output_tokens: null, output_over_limit: null, margin_tokens: null });
    expect(ledger.listRejections("alt")).toEqual([]);
    ledger.close();
  });

  it("ein Kostenbuch von v0.1.4 bekommt die Zuschlagsspalte auch in rejections; alte Zeilen gelten mit Zuschlag 0", async () => {
    const h = await harness();
    const token = h.addTrial({ trial_id: "run-x-A2", max_input_tokens: 100 + INCR - 1 });
    h.fake.enqueue(json("g1", 100, 20));
    await h.chat(token, FIRST);
    await h.chat(token, SECOND);
    // Zustand v0.1.4 an einer Kopie nachbilden: Spalte fehlt in beiden Tabellen
    const dir = await mkdtemp(join(tmpdir(), "t01-ledger-v014-"));
    tmp.push(dir);
    const path = join(dir, "ledger.sqlite");
    await copyFile(h.ledgerPath, path);
    await copyFile(`${h.ledgerPath}-wal`, `${path}-wal`).catch(() => undefined);
    const db = new DatabaseSync(path);
    db.exec("ALTER TABLE rejections DROP COLUMN margin_tokens; ALTER TABLE requests DROP COLUMN margin_tokens;");
    db.close();
    const reopened = new Ledger(path);
    expect(reopened.listRejections(h.experimentId)[0]).toMatchObject({ code: "input_limit", margin_tokens: null });
    expect(reopened.listRequests(h.experimentId)[0]).toMatchObject({ margin_tokens: null });
    reopened.close();
  });

  it("wertet Kostenbuch-Kopien offline aus und prüft die Abnahmekriterien", async () => {
    const h = await harness();
    const token = h.addTrial({ trial_id: "run-x-A5" });
    h.fake.enqueue(json("g1", 100, 20), json("g2", 150, 5));
    await h.chat(token, FIRST);
    await h.chat(token, SECOND);
    const run = await mkdtemp(join(tmpdir(), "t01-run-"));
    tmp.push(run);
    await copyFile(h.ledgerPath, join(run, "ledger.sqlite"));
    await copyFile(`${h.ledgerPath}-wal`, join(run, "ledger.sqlite-wal")).catch(() => undefined);
    const out = join(run, "auswertung");
    const logs: string[] = [];
    expect(await runEstimateReport(["--run", run, "--out", out], { log: (s) => logs.push(s), now: () => Date.parse("2026-12-08T12:00:00Z") })).toBe(0);
    const data = JSON.parse(await readFile(join(out, "estimate-report.json"), "utf8"));
    expect(data.acceptance).toEqual([{ model: "author/model-a", no_underestimation: true, reserve_min_non_negative: true, decisions_reproduced: true }]);
    expect(data.models[0]).toMatchObject({ method_counts: { full: 1, incremental: 1 }, fallback_reasons: { first: 1 } });
    expect(data.models[0].incremental_continuations).toMatchObject({ settled: 1, underestimated: 0, reserve_min: INCR - 150 });
    const md = await readFile(join(out, "estimate-report.md"), "utf8");
    expect(md).toContain("| author/model-a | ja | ja | ja |");
    expect(md).toContain("erster Request der Unterhaltung: 1");
  });

  it("ohne Laufordner Fehlercode", async () => {
    expect(await runEstimateReport([], { err: () => undefined })).toBe(2);
  });
});
