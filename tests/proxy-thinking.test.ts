// Thinking-Vorgabe im Proxy (SPEC, offener Punkt 9): Profil vor Request, reasoning_effort → reasoning.effort.
import { afterEach, describe, expect, it } from "vitest";
import { createPiTrialSession } from "../src/pi/trial-session.ts";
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
