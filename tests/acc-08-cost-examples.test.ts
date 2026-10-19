// Abnahmetest 8: Rechenbeispiele aus Konzept 7.3 und ein Tarif pro Token statt pro Million.
import { describe, expect, it } from "vitest";
import { RoutePrice } from "../contracts/index.ts";
import { calculateCostUsd, reservationNano } from "../src/accounting/usage.ts";
import { usdToNano } from "../src/accounting/money.ts";

const price = (input: number, output: number, unit: "per_million_tokens" | "per_token" = "per_million_tokens", extra = {}) =>
  RoutePrice.parse({ currency: "USD", unit, input, output, source: "konzept-7.3", retrieved_at: "2026-10-19T08:00:00Z", ...extra });

const usage = (input: number, output: number, cached: number | null = null) => ({
  input_tokens: input,
  output_tokens: output,
  cached_input_tokens: cached,
  cache_write_tokens: null,
});

describe("Abnahmetest 8: Rechenbeispiele Konzept 7.3", () => {
  it.each([
    [0.5, 2, 0.553, 1.659],
    [3, 15, 3.78, 11.34],
    [15, 75, 18.9, 56.7],
  ])("Tarif %s / %s USD pro Million: Screen %s, Verify %s", (inp, out, screen, verify) => {
    const p = price(inp, out);
    expect(usdToNano(calculateCostUsd(usage(490_000, 154_000), p))).toBe(usdToNano(screen));
    expect(usdToNano(calculateCostUsd(usage(1_470_000, 462_000), p))).toBe(usdToNano(verify));
  });

  it("Tarif pro Token ergibt denselben Betrag ohne zusätzliche Millionenteilung", () => {
    const perToken = price(0.000003, 0.000015, "per_token");
    expect(usdToNano(calculateCostUsd(usage(490_000, 154_000), perToken))).toBe(usdToNano(3.78));
  });

  it("gecachter Input wird einmal zum Cachetarif gezählt, nicht zusätzlich", () => {
    const p = price(3, 15, "per_million_tokens", { cache_read: 0.3 });
    // 100k Input, davon 60k aus dem Cache: 40k × 3 + 60k × 0,3 = 0,12 + 0,018
    expect(usdToNano(calculateCostUsd(usage(100_000, 0, 60_000), p))).toBe(usdToNano(0.138));
  });

  it("Requestgebühr wird je Request addiert", () => {
    const p = price(3, 15, "per_million_tokens", { request_fee: 0.001 });
    expect(usdToNano(calculateCostUsd(usage(0, 0), p))).toBe(usdToNano(0.001));
  });

  it("Reservierung nimmt den teuersten Inputtarif und volles max_tokens", () => {
    const p = price(3, 15, "per_million_tokens", { cache_write: 3.75 });
    // 1000 × 3,75/M + 2000 × 15/M = 0,00375 + 0,03
    expect(reservationNano(1000, 2000, p)).toBe(usdToNano(0.03375));
  });
});
