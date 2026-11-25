// Proxy, Budgetwächter und Kostenbuch gegen simulierten OpenRouter.
// Abnahmetests 3, 5, 7, 14, 26, 27, 38 sowie Teil 2 von 36 (Agent kann Modell/Trial nicht wechseln).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Ledger } from "../src/accounting/ledger.ts";
import { usdToNano } from "../src/accounting/money.ts";
import { reconcilePending, reconcileWithBackoff } from "../src/accounting/reconcile.ts";
import { createHarness, type Harness, MSG, TEST_PRICE } from "./fakes/harness.ts";

let h: Harness;
afterEach(async () => {
  // Nicht jeder Test baut einen Harness auf; doppeltes Aufräumen vermeiden
  if (h) await h.cleanup();
  h = undefined as unknown as Harness;
});

const usage = (prompt: number, completion: number, extra: Record<string, unknown> = {}) => ({
  prompt_tokens: prompt,
  completion_tokens: completion,
  total_tokens: prompt + completion,
  ...extra,
});

describe("Grundfunktion", () => {
  beforeEach(async () => {
    h = await createHarness();
  });

  it("leitet weiter, bindet das Modell an den Trial und bucht gemessene Kosten", async () => {
    const token = h.addTrial({ trial_id: "t-basic" });
    h.fake.enqueue({ kind: "json", id: "gen-1", usage: usage(20, 5, { cost: 0.000135 }) });
    const res = await h.chat(token, { ...MSG, model: "anderer/teurer-kandidat", max_tokens: 100 });
    expect(res.status).toBe(200);

    const sent = h.fake.requests[0]!;
    expect(sent.body.model).toBe("author/model-a"); // Abnahmetest 36: kein Modellwechsel durch den Agenten
    expect(sent.headers.authorization).toBe("Bearer sk-test-not-real"); // echter Key nur im Proxy
    expect(sent.body.max_tokens).toBe(100);

    const [row] = h.ledger.listRequests(h.experimentId);
    expect(row).toMatchObject({ status: "settled", generation_id: "gen-1", input_tokens: 20, output_tokens: 5, cost_source: "measured" });
    expect(row!.cost_nano).toBe(usdToNano(0.000135));
  });

  it("weist unbekannte Zugangsdaten ab, ohne den Provider zu erreichen", async () => {
    const res = await h.chat("sk-or-v1-echter-key", MSG);
    expect(res.status).toBe(401);
    expect(h.fake.completionCount).toBe(0);
  });

  it("berechnet Kosten aus dem Tarif, wenn der Provider keine Kontobelastung liefert", async () => {
    const token = h.addTrial();
    h.fake.enqueue({ kind: "json", id: "gen-calc", usage: usage(1000, 100) });
    await h.chat(token, { ...MSG, max_tokens: 200 });
    const [row] = h.ledger.listRequests(h.experimentId);
    expect(row!.cost_source).toBe("calculated");
    expect(row!.cost_nano).toBe(usdToNano(1000 * 3e-6 + 100 * 15e-6));
  });

  it("kappt max_tokens auf den verbleibenden Outputrahmen und setzt es, wenn es fehlt", async () => {
    const token = h.addTrial({ max_output_tokens: 300 });
    h.fake.enqueue({ kind: "json", id: "g-a", usage: usage(10, 50) }, { kind: "json", id: "g-b", usage: usage(10, 10) });
    await h.chat(token, { ...MSG, max_tokens: 10_000 });
    expect(h.fake.requests[0]!.body.max_tokens).toBe(300);
    await h.chat(token, MSG);
    expect(h.fake.requests[1]!.body.max_tokens).toBe(250); // 300 − 50 tatsächlich verbraucht
  });

  it("verbucht die Stufe aus dem n8n-Header, ohne Trial oder Budget zu ändern", async () => {
    const token = h.addTrial({ trial_id: "t-stage" });
    h.fake.enqueue({ kind: "json", id: "g-stage", usage: usage(10, 10) });
    await h.chat(token, { ...MSG, max_tokens: 50 }, { "x-t01-stage-id": "belegmatrix" });
    expect(h.ledger.listRequests(h.experimentId)[0]).toMatchObject({ trial_id: "t-stage", stage_id: "belegmatrix" });
  });
});

describe("Abnahmetest 3 und 5: Reservierung vor dem Senden", () => {
  it("lehnt einen Request ab, dessen Reservierung das Teilbudget übersteigt, bevor der Provider erreicht wird", async () => {
    // 0,01 EUR Kandidatenbudget ≈ 0,0111 USD; 1000 Output × 15/M = 0,015 USD
    h = await createHarness({ budgetEur: { candidate: 0.01 } });
    const token = h.addTrial();
    const res = await h.chat(token, { ...MSG, max_tokens: 1000 });
    expect(res.status).toBe(402);
    expect((await res.json()).error.code).toBe("budget_role");
    expect(h.fake.completionCount).toBe(0);
  });

  it("gleichzeitige Requests erzeugen keinen doppelten freien Budgetraum", async () => {
    // Budget reicht für genau eine Reservierung von rund 0,015 USD
    h = await createHarness({ budgetEur: { candidate: 0.02 } });
    const a = h.addTrial();
    const b = h.addTrial();
    h.fake.enqueue({ kind: "json", id: "g-1", usage: usage(10, 10) }, { kind: "json", id: "g-2", usage: usage(10, 10) });
    const results = await Promise.all([h.chat(a, { ...MSG, max_tokens: 1000 }), h.chat(b, { ...MSG, max_tokens: 1000 })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 402]);
    expect(h.fake.completionCount).toBe(1);
  });

  it("ein offener Request behält seine Reservierung, auch für einen zweiten Prozess", async () => {
    h = await createHarness({ budgetEur: { candidate: 0.02 } });
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream_abort", id: "g-open" });
    await (await h.chat(token, { ...MSG, max_tokens: 1000, stream: true })).text();
    expect(h.ledger.listRequests(h.experimentId)[0]!.status).toBe("pending");

    // Zweiter Prozess auf demselben Kostenbuch (z. B. Verify-Fortsetzung)
    const other = new Ledger(h.ledgerPath);
    const t2 = "t-second-process";
    other.registerTrial({ ...h.ledger.getTrial(h.ledger.listTrials(h.experimentId)[0]!.trial_id)!, trial_id: t2 });
    const r = other.reserve({ trial_id: t2, stage_id: null, est_input_tokens: 10, max_output_tokens: 1000, reserved_nano: usdToNano(0.015, "ceil"), now_ms: Date.now() });
    expect(r).toMatchObject({ ok: false, code: "budget_role" });
    other.close();
  });

  it("zählt Requests gegen das Requestlimit des Trials", async () => {
    h = await createHarness();
    const token = h.addTrial({ max_requests: 2 });
    h.fake.enqueue({ kind: "json", id: "g-r1", usage: usage(1, 1) }, { kind: "error", status: 500, body: { error: "boom" } });
    expect((await h.chat(token, { ...MSG, max_tokens: 10 })).status).toBe(200);
    expect((await h.chat(token, { ...MSG, max_tokens: 10 })).status).toBe(500);
    const third = await h.chat(token, { ...MSG, max_tokens: 10 });
    expect(third.status).toBe(403);
    expect((await third.json()).error.code).toBe("request_limit");
    expect(h.fake.completionCount).toBe(2);
  });

  it("startet nach Ablauf der Trial-Deadline keinen Request mehr", async () => {
    let now = 1_000_000;
    h = await createHarness({ now: () => now });
    const token = h.addTrial({ deadline_ms: now + 1000 });
    now += 1000;
    const res = await h.chat(token, { ...MSG, max_tokens: 10 });
    expect((await res.json()).error.code).toBe("deadline");
    expect(h.fake.completionCount).toBe(0);
  });
});

describe("Abnahmetest 7: Streaming-Usage genau einmal", () => {
  beforeEach(async () => {
    h = await createHarness();
  });

  it("mehrfache Usage-Snapshots werden nicht addiert, Reasoning nicht zusätzlich berechnet", async () => {
    const token = h.addTrial();
    h.fake.enqueue({
      kind: "stream",
      id: "g-stream",
      usageSnapshots: 3,
      usage: usage(100, 400, { completion_tokens_details: { reasoning_tokens: 300 }, prompt_tokens_details: { cached_tokens: 0 } }),
    });
    const res = await h.chat(token, { ...MSG, max_tokens: 1000, stream: true });
    const text = await res.text();
    expect(text).toContain("data: [DONE]");
    expect(h.fake.requests[0]!.body.stream_options).toEqual({ include_usage: true });

    const rows = h.ledger.listRequests(h.experimentId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "settled", input_tokens: 100, output_tokens: 400, reasoning_tokens: 300 });
    // Reasoning ist Teil der 400 Output-Tokens: 100 × 3/M + 400 × 15/M
    expect(rows[0]!.cost_nano).toBe(usdToNano(100 * 3e-6 + 400 * 15e-6));
  });

  it("eine zweite Abrechnung desselben Requests wird ignoriert", async () => {
    const token = h.addTrial();
    h.fake.enqueue({ kind: "json", id: "g-once", usage: usage(10, 10) });
    await h.chat(token, { ...MSG, max_tokens: 20 });
    const row = h.ledger.listRequests(h.experimentId)[0]!;
    const again = h.ledger.settle(row.request_id, {
      usage: { input_tokens: 999, output_tokens: 999, reasoning_tokens: null, cached_input_tokens: null, cache_write_tokens: null, cost_usd: 1 },
      cost_nano: usdToNano(1),
      cost_source: "measured",
      generation_id: "g-once",
      raw_usage: null,
      now_ms: Date.now(),
    });
    expect(again).toBe(false);
    expect(h.ledger.getRequest(row.request_id)!.input_tokens).toBe(10);
  });
});

describe("Abnahmetest 26: abgebrochener Stream bleibt pending und wird nachgeführt", () => {
  beforeEach(async () => {
    h = await createHarness();
  });

  it("hält die Reservierung und führt über den Generation-Endpoint nach", async () => {
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream_abort", id: "g-abort" });
    await (await h.chat(token, { ...MSG, max_tokens: 500, stream: true })).text();
    let [row] = h.ledger.listRequests(h.experimentId);
    expect(row).toMatchObject({ status: "pending", generation_id: "g-abort", cost_source: "pending", cost_nano: null });
    expect(row!.reserved_nano).toBeGreaterThan(0);

    h.fake.generations.set("g-abort", { native_tokens_prompt: 30, native_tokens_completion: 12, native_tokens_reasoning: 4, total_cost: 0.00021 });
    const result = await reconcilePending(h.ledger, h.experimentId, { baseUrl: h.fake.baseUrl, apiKey: "sk-test-not-real" }, TEST_PRICE);
    expect(result.settled).toEqual([row!.request_id]);
    [row] = h.ledger.listRequests(h.experimentId);
    expect(row).toMatchObject({ status: "settled", input_tokens: 30, output_tokens: 12, reasoning_tokens: 4, cost_source: "measured" });
    expect(h.fake.completionCount).toBe(1); // Nachführung erzeugt keine neue Modellanfrage
  });

  it("ohne Generation-ID bleibt der Fall offen", async () => {
    const token = h.addTrial();
    h.fake.enqueue({ kind: "error", status: 502, body: { error: { message: "upstream" } } });
    await h.chat(token, { ...MSG, max_tokens: 50 });
    const result = await reconcilePending(h.ledger, h.experimentId, { baseUrl: h.fake.baseUrl, apiKey: "x" }, TEST_PRICE);
    expect(result.stillPending).toHaveLength(1);
    expect(h.fake.generationLookups).toHaveLength(0);
  });

  it("versucht die Nachführung nur begrenzt oft", async () => {
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream_abort", id: "g-never" });
    await (await h.chat(token, { ...MSG, max_tokens: 50, stream: true })).text();
    for (let i = 0; i < 5; i++) await reconcilePending(h.ledger, h.experimentId, { baseUrl: h.fake.baseUrl, apiKey: "x" }, TEST_PRICE);
    expect(h.fake.generationLookups).toHaveLength(3);
  });

  it("führt eine verspätet abrufbare Generation in einem späteren Durchlauf nach (SPEC, Punkt 10)", async () => {
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream_abort", id: "g-late" });
    await (await h.chat(token, { ...MSG, max_tokens: 50, stream: true })).text();
    const sleeps: number[] = [];
    const result = await reconcileWithBackoff(h.ledger, h.experimentId, { baseUrl: h.fake.baseUrl, apiKey: "x" }, TEST_PRICE, {
      sleep: async (ms) => {
        sleeps.push(ms);
        // Erst nach der Wartezeit liefert der Endpoint die Generation (erster Abruf: 404)
        h.fake.generations.set("g-late", { native_tokens_prompt: 30, native_tokens_completion: 12, total_cost: 0.0002 });
      },
    });
    expect(h.fake.generationLookups).toEqual(["g-late", "g-late"]);
    expect(sleeps).toEqual([15_000]);
    expect(result.settled).toHaveLength(1);
    expect(result.stillPending).toHaveLength(0);
  });

  it("wartet nicht, wenn nichts nachführbar ist", async () => {
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream_abort", id: "g-gone" });
    await (await h.chat(token, { ...MSG, max_tokens: 50, stream: true })).text();
    const sleeps: number[] = [];
    const result = await reconcileWithBackoff(h.ledger, h.experimentId, { baseUrl: h.fake.baseUrl, apiKey: "x" }, TEST_PRICE, {
      sleep: async (ms) => void sleeps.push(ms),
    });
    // Drei Versuche (Obergrenze), danach kein weiteres Warten
    expect(h.fake.generationLookups).toHaveLength(3);
    expect(sleeps).toEqual([15_000, 60_000]);
    expect(result.stillPending).toHaveLength(1);
  });
});

describe("Abnahmetest 27: native Inputusage gegen Reservierung", () => {
  it("stoppt das Experiment vor weiteren Calls, wenn die Schätzung unterschritten wurde", async () => {
    h = await createHarness();
    const token = h.addTrial();
    h.fake.enqueue({ kind: "json", id: "g-under", usage: usage(50_000, 10) });
    await h.chat(token, { ...MSG, max_tokens: 50 });
    const row = h.ledger.listRequests(h.experimentId)[0]!;
    expect(row.input_underestimated).toBe(1);
    expect(h.ledger.getExperiment(h.experimentId)!.halted_reason).toMatch(/Inputschätzung unterschritten/);

    h.fake.enqueue({ kind: "json", id: "g-after", usage: usage(1, 1) });
    const next = await h.chat(token, { ...MSG, max_tokens: 50 });
    expect((await next.json()).error.code).toBe("experiment_halted");
    expect(h.fake.completionCount).toBe(1);
  });
});

describe("Abnahmetest 38: jede Providerrequest-ID genau einmal, kein automatisches Erneuern", () => {
  beforeEach(async () => {
    h = await createHarness();
  });

  it("dieselbe Generation-ID wird auch aus einem zweiten Prozess nicht doppelt gebucht", async () => {
    const token = h.addTrial({ trial_id: "t-a" });
    h.fake.enqueue({ kind: "json", id: "g-dup", usage: usage(10, 10, { cost: 0.001 }) });
    // max_tokens so, dass die Reservierung über den abgerechneten Kosten liegt (sonst Stopp wegen Kostenüberschreitung)
    await h.chat(token, { ...MSG, max_tokens: 100 });

    const other = new Ledger(h.ledgerPath);
    other.registerTrial({ ...h.ledger.getTrial("t-a")!, trial_id: "t-b" });
    const r = other.reserve({ trial_id: "t-b", stage_id: null, est_input_tokens: 10, max_output_tokens: 20, reserved_nano: 1000, now_ms: Date.now() });
    expect(r.ok).toBe(true);
    expect(() =>
      other.settle((r as { request_id: string }).request_id, {
        usage: { input_tokens: 10, output_tokens: 10, reasoning_tokens: null, cached_input_tokens: null, cache_write_tokens: null, cost_usd: 0.001 },
        cost_nano: usdToNano(0.001),
        cost_source: "measured",
        generation_id: "g-dup",
        raw_usage: null,
        now_ms: Date.now(),
      }),
    ).toThrow(/bereits gebucht/);
    other.close();
    const settled = h.ledger.listRequests(h.experimentId).filter((x) => x.generation_id === "g-dup");
    expect(settled).toHaveLength(1);
  });

  it("ein zweiter Prozess kann ein bestehendes Experiment nicht mit höherem Budget neu anlegen", () => {
    const before = h.ledger.getExperiment(h.experimentId)!;
    const other = new Ledger(h.ledgerPath);
    const after = other.ensureExperiment({
      experiment_id: h.experimentId,
      budget_eur: { candidate: 100, judge: 100, setup: 100, max_total: 300 },
      eur_per_usd: 0.9,
      fx_source: "test",
    });
    other.close();
    expect(after).toEqual(before);
  });
});

describe("Abnahmetest 14: kein Fallback-, Auflade- oder Budgeterhöhungsweg", () => {
  it("entfernt Fallback- und Routingfelder und vermerkt sie", async () => {
    h = await createHarness();
    const token = h.addTrial();
    h.fake.enqueue({ kind: "json", id: "g-fb", usage: usage(5, 5) });
    await h.chat(token, {
      ...MSG,
      max_tokens: 20,
      models: ["billig/fallback"],
      provider: { order: ["x"], allow_fallbacks: true },
      route: "fallback",
      transforms: ["middle-out"],
      unbekannt: 1,
    });
    const body = h.fake.requests[0]!.body;
    for (const k of ["models", "provider", "route", "transforms", "unbekannt"]) expect(body).not.toHaveProperty(k);
    expect(JSON.parse(h.ledger.listRequests(h.experimentId)[0]!.dropped_params!)).toEqual([
      "models (proxy-owned)",
      "provider (proxy-owned)",
      "route (proxy-owned)",
      "transforms (proxy-owned)",
      "unbekannt",
    ]);
  });

  it("nach ausgeschöpftem Budget bleibt jeder weitere Request abgelehnt, ohne Wiederholung", async () => {
    h = await createHarness({ budgetEur: { candidate: 0.02 } });
    const token = h.addTrial();
    h.fake.enqueue({ kind: "json", id: "g-last", usage: usage(10, 1000, { cost: 0.0222 }) });
    expect((await h.chat(token, { ...MSG, max_tokens: 1000 })).status).toBe(200);
    // Abgerechnet über Reservierung und Budget: Experimentstopp (403) bzw. Budgetablehnung (402), nie ein weiterer Providercall
    for (let i = 0; i < 3; i++) expect([402, 403]).toContain((await h.chat(token, { ...MSG, max_tokens: 10 })).status);
    expect(h.fake.completionCount).toBe(1);
  });

  it("Abrechnung über der Reservierung stoppt das Experiment (Route teurer als geplant)", async () => {
    h = await createHarness();
    const token = h.addTrial();
    // Reservierung für 20 Output-Token zum Testtarif liegt weit unter 0,01 USD
    h.fake.enqueue({ kind: "json", id: "g-teuer", usage: usage(10, 20, { cost: 0.01 }) });
    expect((await h.chat(token, { ...MSG, max_tokens: 20 })).status).toBe(200);
    expect(h.ledger.getExperiment(h.experimentId)!.halted_reason).toMatch(/Kosten über Reservierung/);
    const next = await h.chat(token, { ...MSG, max_tokens: 20 });
    expect((await next.json()).error.code).toBe("experiment_halted");
    expect(h.fake.completionCount).toBe(1);
  });

  it("das Kostenbuch bietet keine Methode zum Erhöhen oder Nachladen", () => {
    const methods = Object.getOwnPropertyNames(Ledger.prototype).join(" ");
    expect(methods).not.toMatch(/increase|raise|topUp|top_up|refill|reset|setLimit|updateBudget/i);
  });
});

describe("Provider lehnt Zugang ab (401/402/403, Befund 2026-11-25)", () => {
  beforeEach(async () => {
    h = await createHarness();
  });

  it("stoppt das Experiment; folgende Requests erreichen den Provider nicht; Reservierung mit 0 abgeschlossen", async () => {
    const token = h.addTrial({ trial_id: "t-401" });
    h.fake.enqueue({ kind: "error", status: 401, body: { error: { message: "API key expired", code: 401 } } });
    expect((await h.chat(token, { ...MSG, max_tokens: 100 })).status).toBe(401);
    const second = await h.chat(token, { ...MSG, max_tokens: 100 });
    expect((await second.json()).error.code).toBe("experiment_halted");
    expect(h.fake.completionCount).toBe(1);
    const [row] = h.ledger.listRequests(h.experimentId);
    expect(row).toMatchObject({ status: "settled", cost_nano: 0, cost_source: "rejected", error: "HTTP 401: API key expired" });
    expect(h.ledger.getExperiment(h.experimentId)).toMatchObject({ halted_kind: "provider", halted_reason: expect.stringContaining("HTTP 401") });
  });

  it("mit Generation-ID bleibt der Request offen; der Stopp gilt trotzdem", async () => {
    const token = h.addTrial({ trial_id: "t-403" });
    h.fake.enqueue({ kind: "error", status: 403, body: { id: "gen-403", error: { message: "Forbidden" } } });
    await (await h.chat(token, { ...MSG, max_tokens: 100 })).text();
    expect(h.ledger.listPending(h.experimentId)).toHaveLength(1);
    expect(h.ledger.getExperiment(h.experimentId)!.halted_kind).toBe("provider");
  });

  it("Stopp aus dem Kostenbuch (Inputschätzung) trägt nicht die Art provider", async () => {
    const token = h.addTrial({ trial_id: "t-mix" });
    h.fake.enqueue({ kind: "json", id: "g-under", usage: usage(1_000_000, 1) });
    await (await h.chat(token, { ...MSG, max_tokens: 100 })).text();
    const before = h.ledger.getExperiment(h.experimentId)!;
    expect(before.halted_reason).toContain("Inputschätzung unterschritten");
    expect(before.halted_kind).toBeNull();
  });
});

describe("Kostenbuch vor halted_kind", () => {
  it("ein altes Kostenbuch ohne Spalte halted_kind bleibt lesbar", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "t01-ledger-alt-"));
    try {
      const path = join(dir, "ledger.sqlite");
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE experiments (experiment_id TEXT PRIMARY KEY, candidate_limit_nano INTEGER NOT NULL, judge_limit_nano INTEGER NOT NULL,
        setup_limit_nano INTEGER NOT NULL, total_limit_nano INTEGER NOT NULL, eur_per_usd REAL NOT NULL, fx_source TEXT NOT NULL, halted_reason TEXT);
        INSERT INTO experiments VALUES ('alt', 1, 1, 1, 1, 0.9, 'test', NULL);`);
      db.close();
      const ledger = new Ledger(path);
      expect(ledger.getExperiment("alt")).toMatchObject({ experiment_id: "alt", halted_kind: null });
      ledger.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
