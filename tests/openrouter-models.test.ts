// Tarif aus /models: belastbar übernehmen, fehlende Pflichtpreise nicht raten (Konzept 3.2, 7.4).
import { describe, expect, it } from "vitest";
import { routePriceFromEntry } from "../src/provider/openrouter-models.ts";

const AT = "2026-10-21T08:00:00Z";

describe("Tarif aus /models", () => {
  it("übernimmt Preise je Token, Cache und Requestgebühr", () => {
    const p = routePriceFromEntry(
      { id: "a/b", pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", request: "0.001" } },
      "test",
      AT,
    );
    expect(p).toMatchObject({ unit: "per_token", input: 0.000003, output: 0.000015, cache_read: 0.0000003, request_fee: 0.001 });
    expect(p.cache_write).toBeUndefined();
  });

  it("wirft, wenn ein Pflichtpreis fehlt, statt 0 anzunehmen", () => {
    expect(() => routePriceFromEntry({ id: "a/b", pricing: { prompt: "0.000003" } }, "test", AT)).toThrow(/„completion“ fehlt/);
    expect(() => routePriceFromEntry({ id: "a/b" }, "test", AT)).toThrow(/„prompt“ fehlt/);
  });
});
