// Tarif aus /models: belastbar übernehmen, fehlende Pflichtpreise nicht raten (Konzept 3.2, 7.4).
import { describe, expect, it } from "vitest";
import { reasoningRoute, routePriceFromEntry } from "../src/provider/openrouter-models.ts";
import { effortForShare } from "../src/proxy/params.ts";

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

describe("Reasoning-Steuerung der Route (Befund C.6)", () => {
  it("unterscheidet Budget, nur Stufen und keine Angabe", () => {
    expect(reasoningRoute({ id: "g", reasoning: { supports_max_tokens: true, supported_efforts: ["high", "low"] } })).toEqual({ control: "budget", supported_efforts: ["high", "low"] });
    expect(reasoningRoute({ id: "m", reasoning: { supported_efforts: ["high", "medium", "low"], default_effort: "high" } })).toEqual({ control: "effort", supported_efforts: ["high", "medium", "low"] });
    expect(reasoningRoute({ id: "a", reasoning: { supported_efforts: null } })).toEqual({ control: "effort", supported_efforts: null });
    expect(reasoningRoute({ id: "x", reasoning: { mandatory: true } })).toEqual({ control: "unknown", supported_efforts: null });
    expect(reasoningRoute({ id: "y" })).toEqual({ control: "unknown", supported_efforts: null });
  });

  it("übersetzt den Anteil in die höchste Stufe, die ihn nicht übersteigt, nur aus den angebotenen", () => {
    expect(effortForShare(0.5, null)).toBe("medium");
    expect(effortForShare(0.3, null)).toBe("low");
    expect(effortForShare(0.85, null)).toBe("high");
    expect(effortForShare(0.05, null)).toBe("minimal");
    expect(effortForShare(0.5, ["high", "low"])).toBe("low");
    expect(effortForShare(0.1, ["high", "medium"])).toBe("medium");
    expect(effortForShare(0.5, ["none"])).toBe("low");
  });
});
