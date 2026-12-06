// Inputschätzung mit Aufschlag je Nachricht und Tool (SPEC, offener Punkt 4).
// Nachbau des ersten Pi-Requests aus dem A.4-Lauf gegen den simulierten Provider.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { countReferenceTokens, estimateFromReference, estimateInputTokens, INPUT_OVERHEAD_PER_MESSAGE, INPUT_OVERHEAD_PER_TOOL } from "../src/accounting/tokenizer.ts";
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

describe("Schätzung aus Referenz mit Aufschlag (v0.1.2)", () => {
  it("Aufschlag 0 entspricht der Schätzung bis v0.1.1", () => {
    for (const [ref, f] of [[1247, 1.5], [4737, 2.02], [44558, 1.25]] as const) {
      expect(estimateFromReference(ref, f)).toBe(Math.ceil(ref * f));
      expect(estimateFromReference(ref, f, 0)).toBe(Math.ceil(ref * f));
    }
  });

  it("Aufschlag wird vor dem Aufrunden addiert", () => {
    expect(estimateFromReference(1247, 1.25, 1000)).toBe(Math.ceil(1247 * 1.25 + 1000));
    expect(estimateFromReference(20000, 1.25, 1000)).toBe(26000);
  });

  it("deckt die gemessenen Grok-Fälle mit Aufschlag 1000 und Faktor 1,25 ab", () => {
    // Referenz → nativ aus den Grok-Läufen 2026-12-03/06 (Route xai), u. a. die beiden Stopp-Requests
    for (const [ref, native] of [[1247, 2282], [1747, 2760], [2304, 3298], [4389, 5303], [10226, 10767], [44558, 21835]] as const) {
      expect(estimateFromReference(ref, 1.25, 1000)).toBeGreaterThanOrEqual(native);
    }
  });
});
