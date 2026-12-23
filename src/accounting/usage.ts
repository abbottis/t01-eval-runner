import type { RoutePrice } from "../../contracts/index.ts";
import { usdToNano } from "./money.ts";

/**
 * Normalisierte Usage eines Requests. `reasoning_tokens` und `cached_input_tokens` sind
 * Teilmengen von output bzw. input und werden nie zusätzlich addiert (Abnahmetest 7).
 */
export interface NormalizedUsage {
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number | null;
  cached_input_tokens: number | null;
  cache_write_tokens: number | null;
  /** Tatsächliche Kontobelastung laut Provider, falls geliefert. */
  cost_usd: number | null;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** OpenRouter-Usage aus Chat-Completion-Antwort oder letztem Streamchunk. */
export function normalizeOpenRouterUsage(raw: unknown): NormalizedUsage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const u = raw as Record<string, any>;
  const input = num(u.prompt_tokens);
  const output = num(u.completion_tokens);
  if (input === null || output === null) return null;
  return {
    input_tokens: input,
    output_tokens: output,
    reasoning_tokens: num(u.completion_tokens_details?.reasoning_tokens),
    cached_input_tokens: num(u.prompt_tokens_details?.cached_tokens),
    cache_write_tokens: num(u.prompt_tokens_details?.cache_write_tokens),
    cost_usd: num(u.cost),
  };
}

/** Usage aus dem OpenRouter-Generation-Endpoint (Nachführung, Konzept 7.4 Punkt 6). */
export function normalizeOpenRouterGeneration(raw: unknown): NormalizedUsage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const d = (raw as Record<string, any>).data ?? raw;
  const input = num(d.native_tokens_prompt) ?? num(d.tokens_prompt);
  const output = num(d.native_tokens_completion) ?? num(d.tokens_completion);
  if (input === null || output === null) return null;
  return {
    input_tokens: input,
    output_tokens: output,
    reasoning_tokens: num(d.native_tokens_reasoning),
    cached_input_tokens: num(d.native_tokens_cached),
    cache_write_tokens: null,
    cost_usd: num(d.total_cost),
  };
}

/** Preis je einzelnem Token, unabhängig von der gespeicherten Einheit (Abnahmetest 8). */
export function perToken(price: RoutePrice, field: "input" | "output" | "cache_read" | "cache_write"): number {
  const v = price[field] ?? price.input;
  return price.unit === "per_token" ? v : v / 1_000_000;
}

/**
 * Kosten aus Tarif (Konzept 8.2), wenn der Provider keine Kontobelastung liefert.
 * Gecachter Input wird nur einmal gezählt: zum Cachetarif statt zusätzlich zum Inputtarif.
 */
export function calculateCostUsd(usage: Pick<NormalizedUsage, "input_tokens" | "output_tokens" | "cached_input_tokens" | "cache_write_tokens">, price: RoutePrice): number {
  const cached = Math.min(usage.cached_input_tokens ?? 0, usage.input_tokens);
  const written = Math.min(usage.cache_write_tokens ?? 0, usage.input_tokens - cached);
  const plain = usage.input_tokens - cached - written;
  return (
    plain * perToken(price, "input") +
    cached * perToken(price, "cache_read") +
    written * perToken(price, "cache_write") +
    usage.output_tokens * perToken(price, "output") +
    price.request_fee
  );
}

/**
 * `rejected`: Provider hat den Request abgewiesen (401/402/403 ohne Generation-ID), nichts abgerechnet.
 * `key_residual`: Schlussabrechnung über den Verbrauch eines exklusiven Keys, Tokens unbekannt (v0.3.0, Konzept 1.6, 7.4 Punkt 6).
 */
export type CostSource = "measured" | "calculated" | "pending" | "rejected" | "key_residual";

export function settledCost(usage: NormalizedUsage, price: RoutePrice): { nano: number; source: CostSource } {
  if (usage.cost_usd !== null) return { nano: usdToNano(usage.cost_usd), source: "measured" };
  return { nano: usdToNano(calculateCostUsd(usage, price)), source: "calculated" };
}

/**
 * Konservative Reservierung vor dem Senden: gesamter Input zum teuersten Inputtarif,
 * Output in voller Höhe des gesendeten max_tokens, plus Requestgebühr.
 */
export function reservationNano(estInputTokens: number, maxOutputTokens: number, price: RoutePrice): number {
  const inputRate = Math.max(perToken(price, "input"), perToken(price, "cache_write"), perToken(price, "cache_read"));
  return usdToNano(estInputTokens * inputRate + maxOutputTokens * perToken(price, "output") + price.request_fee, "ceil");
}
