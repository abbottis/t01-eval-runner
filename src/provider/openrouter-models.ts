import { RoutePrice } from "../../contracts/index.ts";

/**
 * Tarif einer Route aus dem öffentlichen OpenRouter-Endpunkt /models (ohne Schlüssel).
 * Nicht ableitbare Preisangaben werden nicht geraten (Konzept 3.2): fehlt ein Pflichtpreis, Fehler.
 */

export interface OpenRouterModelEntry {
  id: string;
  context_length?: number;
  supported_parameters?: string[];
  pricing?: Record<string, string | number | undefined>;
}

export async function fetchModelEntry(baseUrl: string, modelId: string, fetchImpl: typeof fetch = fetch): Promise<OpenRouterModelEntry | null> {
  const r = await fetchImpl(`${baseUrl}/models`);
  if (!r.ok) throw new Error(`/models antwortete HTTP ${r.status}`);
  const body = (await r.json()) as { data?: OpenRouterModelEntry[] };
  return body.data?.find((m) => m.id === modelId) ?? null;
}

export function routePriceFromEntry(entry: OpenRouterModelEntry, source: string, retrievedAt: string): RoutePrice {
  const p = entry.pricing ?? {};
  const required = (key: string): number => {
    const v = p[key];
    if (v === undefined || v === null || v === "" || !Number.isFinite(Number(v))) throw new Error(`${entry.id}: Preis „${key}“ fehlt in /models`);
    return Number(v);
  };
  const optional = (key: string): number | undefined => (p[key] === undefined ? undefined : Number(p[key]));
  return RoutePrice.parse({
    currency: "USD",
    unit: "per_token",
    input: required("prompt"),
    output: required("completion"),
    cache_read: optional("input_cache_read"),
    cache_write: optional("input_cache_write"),
    request_fee: optional("request") ?? 0,
    source,
    retrieved_at: retrievedAt,
  });
}
