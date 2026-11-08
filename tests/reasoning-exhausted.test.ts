// SPEC, Punkt 12: Vermerk, wenn Reasoning den Output eines Requests aufgebraucht hat (Befund A1, 2026-11-08).
import { describe, expect, it } from "vitest";
import { isReasoningExhausted } from "../src/reporting/report.ts";
describe("Vermerk: Reasoning hat den Output aufgebraucht (SPEC 12)", () => {
  const row = (o: Partial<Parameters<typeof isReasoningExhausted>[0]>) => ({ status: "settled", output_tokens: 6000, reasoning_tokens: 5999, max_output_tokens: 6000, ...o }) as Parameters<typeof isReasoningExhausted>[0];
  it("greift nur bei ausgeschöpftem Höchstwert und fast reinem Reasoning", () => {
    expect(isReasoningExhausted(row({}))).toBe(true);
    expect(isReasoningExhausted(row({ reasoning_tokens: 3142, output_tokens: 4665 }))).toBe(false); // Inhalt geliefert
    expect(isReasoningExhausted(row({ output_tokens: 5000, reasoning_tokens: 5000 }))).toBe(false); // nicht am Höchstwert
    expect(isReasoningExhausted(row({ reasoning_tokens: null }))).toBe(false); // unbekannt bleibt kein Befund
    expect(isReasoningExhausted(row({ status: "pending" }))).toBe(false);
  });
});
