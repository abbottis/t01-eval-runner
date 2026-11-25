// Thinking-Vorgabe im Proxy (SPEC, offener Punkt 9): Profil vor Request, reasoning_effort → reasoning.effort.
import { afterEach, describe, expect, it } from "vitest";
import { createPiTrialSession } from "../src/pi/trial-session.ts";
import type { ReasoningRoute } from "../src/provider/openrouter-models.ts";
import type { ThinkingPolicy } from "../src/proxy/params.ts";
import { FakeExecutor } from "./fakes/fake-executor.ts";
import { createHarness, type Harness, MSG } from "./fakes/harness.ts";

let h: Harness;
afterEach(async () => {
  await h.cleanup();
});

const ok = { kind: "json" as const, id: "g-t", usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } };

async function send(thinking: ThinkingPolicy | undefined, extra: Record<string, unknown>) {
  h = await createHarness(thinking ? { thinking } : {});
  const token = h.addTrial();
  h.fake.enqueue(ok);
  await h.chat(token, { ...MSG, max_tokens: 20, ...extra });
  return { upstream: h.fake.requests[0]!.body, row: h.ledger.listRequests(h.experimentId)[0]! };
}

describe("Thinking im Proxy", () => {
  it("standard: übersetzt reasoning_effort auf reasoning.effort und filtert store", async () => {
    const { upstream, row } = await send(undefined, { reasoning_effort: "medium", store: false });
    expect(upstream.reasoning).toEqual({ effort: "medium" });
    expect(upstream).not.toHaveProperty("reasoning_effort");
    expect(upstream).not.toHaveProperty("store");
    expect(row.dropped_params).toContain("reasoning_effort→reasoning.effort");
  });

  it("standard mit Profil-Effort: Profil hat Vorrang vor dem Request", async () => {
    const { upstream, row } = await send({ mode: "standard", effort: "high" }, { reasoning_effort: "low" });
    expect(upstream.reasoning).toEqual({ effort: "high" });
    expect(row.dropped_params).toContain("reasoning.effort (Profil)");
  });

  it("standard ohne Angabe: sendet kein Reasoning-Feld (Route entscheidet)", async () => {
    const { upstream } = await send(undefined, {});
    expect(upstream).not.toHaveProperty("reasoning");
  });

  it("off: sendet keine Reasoning-Felder, auch wenn der Client sie setzt", async () => {
    const { upstream, row } = await send({ mode: "off" }, { reasoning_effort: "high", reasoning: { effort: "high" } });
    expect(upstream).not.toHaveProperty("reasoning");
    expect(upstream).not.toHaveProperty("reasoning_effort");
    expect(row.dropped_params).toContain("reasoning (thinking off)");
  });

  it("Pi mit Thinking medium kommt beim Provider als reasoning.effort an", async () => {
    h = await createHarness();
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream", id: "g-pi", usage: { prompt_tokens: 10, completion_tokens: 1 }, content: ["ok"] });
    const pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: new FakeExecutor(), systemPrompt: "x", model: { reasoning: true }, thinkingLevel: "medium" });
    await pi.session.prompt("Hallo");
    await pi.dispose();
    expect(h.fake.requests[0]!.body.reasoning).toEqual({ effort: "medium" });
  });
});

// SPEC, Punkt 12: Reasoning-Deckel je Aufgabe (Entscheidung Tobias, 2026-11-08, nach Befund A1)
describe("Reasoning-Deckel", () => {
  async function capped(thinking: ThinkingPolicy | undefined, reasoningShare: number | undefined, extra: Record<string, unknown>, maxOutput = 16_000) {
    h = await createHarness(thinking ? { thinking } : {});
    const token = h.addTrial({ max_output_tokens: maxOutput, ...(reasoningShare !== undefined ? { reasoningShare } : {}) });
    h.fake.enqueue(ok);
    await h.chat(token, { ...MSG, ...extra });
    return { upstream: h.fake.requests[0]!.body, row: h.ledger.listRequests(h.experimentId)[0]! };
  }

  it("setzt reasoning.max_tokens auf den Anteil des gesendeten max_tokens", async () => {
    const { upstream, row } = await capped(undefined, 0.5, { max_tokens: 6000 });
    expect(upstream.reasoning).toEqual({ max_tokens: 3000 });
    expect(row.dropped_params).toContain("reasoning.max_tokens=3000 (Deckel)");
  });

  it("rechnet nach dem Kappen auf den Restrahmen", async () => {
    const { upstream } = await capped(undefined, 0.5, { max_tokens: 6000 }, 3518);
    expect(upstream.max_tokens).toBe(3518);
    expect(upstream.reasoning).toEqual({ max_tokens: 1759 });
  });

  it("hat Vorrang vor einem Effort aus Profil oder Client und vermerkt das", async () => {
    const fromClient = await capped(undefined, 0.5, { max_tokens: 4000, reasoning_effort: "medium" });
    expect(fromClient.upstream.reasoning).toEqual({ max_tokens: 2000 });
    expect(fromClient.row.dropped_params).toContain("reasoning.effort→reasoning.max_tokens=2000 (Deckel)");
    await h.cleanup();
    const fromProfile = await capped({ mode: "standard", effort: "high" }, 0.25, { max_tokens: 4000 });
    expect(fromProfile.upstream.reasoning).toEqual({ max_tokens: 1000 });
  });

  it("bleibt bei thinking off und ohne Anteil aus", async () => {
    expect((await capped({ mode: "off" }, 0.5, { max_tokens: 4000 })).upstream).not.toHaveProperty("reasoning");
    await h.cleanup();
    expect((await capped(undefined, undefined, { max_tokens: 4000 })).upstream).not.toHaveProperty("reasoning");
  });
});

// Befund C.6 (2026-11-25): Routen ohne Token-Budget bekommen eine Stufe statt eines Budgets
describe("Reasoning-Deckel je Route", () => {
  async function routed(route: ReasoningRoute | undefined, thinking: ThinkingPolicy | undefined, share: number | undefined, extra: Record<string, unknown> = {}) {
    h = await createHarness(thinking ? { thinking } : {});
    const token = h.addTrial({ ...(share !== undefined ? { reasoningShare: share } : {}), ...(route ? { reasoningRoute: route } : {}) });
    h.fake.enqueue(ok);
    await h.chat(token, { ...MSG, max_tokens: 4000, ...extra });
    return { upstream: h.fake.requests[0]!.body, row: h.ledger.listRequests(h.experimentId)[0]! };
  }

  it("Effort-Route: Anteil 0,5 wird zu medium, kein Budget; ein Client-Effort wird ersetzt", async () => {
    const { upstream, row } = await routed({ control: "effort", supported_efforts: ["high", "medium", "low"] }, undefined, 0.5, { reasoning_effort: "high" });
    expect(upstream.reasoning).toEqual({ effort: "medium" });
    expect(row.dropped_params).toContain("reasoning.effort=medium (Stufe statt Deckel, Route ohne Token-Budget)");
  });

  it("Effort-Route: Profil-Stufe hat Vorrang vor der abgeleiteten Stufe", async () => {
    const { upstream } = await routed({ control: "effort", supported_efforts: null }, { mode: "standard", effort: "low" }, 0.5);
    expect(upstream.reasoning).toEqual({ effort: "low" });
  });

  it("Budget-Route und unbekannte Route: Deckel wie bisher als reasoning.max_tokens", async () => {
    expect((await routed({ control: "budget", supported_efforts: null }, undefined, 0.5)).upstream.reasoning).toEqual({ max_tokens: 2000 });
    await h.cleanup();
    expect((await routed({ control: "unknown", supported_efforts: null }, undefined, 0.5)).upstream.reasoning).toEqual({ max_tokens: 2000 });
    await h.cleanup();
    // Judges geben keine Route mit: unverändert
    expect((await routed(undefined, undefined, 0.5)).upstream.reasoning).toEqual({ max_tokens: 2000 });
  });

  it("Effort-Route bei thinking off oder ohne Anteil: nichts gesetzt", async () => {
    expect((await routed({ control: "effort", supported_efforts: null }, { mode: "off" }, 0.5)).upstream).not.toHaveProperty("reasoning");
    await h.cleanup();
    expect((await routed({ control: "effort", supported_efforts: null }, undefined, undefined)).upstream).not.toHaveProperty("reasoning");
  });
});
