// Inputschätzung mit Aufschlag je Nachricht und Tool (SPEC, offener Punkt 4).
// Nachbau des ersten Pi-Requests aus dem A.4-Lauf gegen den simulierten Provider.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countReferenceTokens, estimateInputTokens, INPUT_OVERHEAD_PER_MESSAGE, INPUT_OVERHEAD_PER_TOOL } from "../src/accounting/tokenizer.ts";
import { DEV_ANSCHLUSS_TASK } from "../src/cli/dev-anschluss-task.ts";
import { createPiTrialSession } from "../src/pi/trial-session.ts";
import { FakeExecutor } from "./fakes/fake-executor.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";

/** Gemessen in A.4 (2026-10-20, minimax/minimax-m3.1-flash:free): nativer Input des ersten Pi-Requests. */
const MEASURED_NATIVE_INPUT = 1164;

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

describe("Inputschätzung", () => {
  it("rechnet Aufschlag je Nachricht und Tool vor dem Faktor ein", () => {
    const body = { messages: [{ role: "user", content: "Hallo" }], tools: [{ type: "function", function: { name: "t" } }] };
    const ref = countReferenceTokens(JSON.stringify({ messages: body.messages, tools: body.tools }));
    expect(estimateInputTokens(body, 1.5)).toBe(Math.ceil((ref + INPUT_OVERHEAD_PER_MESSAGE + INPUT_OVERHEAD_PER_TOOL) * 1.5));
  });

  it("deckt den in A.4 gemessenen ersten Pi-Request mit Reserve ab", async () => {
    const token = h.addTrial({ max_output_tokens: 8_000 });
    h.fake.enqueue({ kind: "stream", id: "g-nachbau", usage: { prompt_tokens: 10, completion_tokens: 1 }, content: ["ok"] });
    const pi = await createPiTrialSession({
      proxyBaseUrl: h.proxyUrl,
      token,
      trialMaxOutputTokens: 8_000,
      executor: new FakeExecutor(),
      systemPrompt: DEV_ANSCHLUSS_TASK.system,
      model: { reasoning: true },
      thinkingLevel: "medium",
    });
    await pi.session.prompt(DEV_ANSCHLUSS_TASK.prompt);
    await pi.dispose();

    const body = h.fake.requests[0]!.body;
    // Nachbau entspricht dem Lauf: 2 Nachrichten, 4 Tools, o200k nahe 717 (Pi-Systemprompt enthält z. B. das Datum)
    expect(body.messages).toHaveLength(2);
    expect(body.tools).toHaveLength(4);
    const ref = countReferenceTokens(JSON.stringify({ messages: body.messages, tools: body.tools }));
    expect(ref).toBeGreaterThan(690);
    expect(ref).toBeLessThan(745);
    // Ohne Aufschlag lag die Schätzung unter dem nativen Wert; mit Aufschlag mindestens 15 % darüber
    expect(Math.ceil(ref * 1.5)).toBeLessThan(MEASURED_NATIVE_INPUT);
    expect(estimateInputTokens(body, 1.5)).toBeGreaterThanOrEqual(Math.ceil(MEASURED_NATIVE_INPUT * 1.15));
  });
});
