import { RoutePrice } from "../../contracts/index.ts";

/**
 * Tarif einer Route aus dem öffentlichen OpenRouter-Endpunkt /models (ohne Schlüssel).
 * Nicht ableitbare Preisangaben werden nicht geraten (Konzept 3.2): fehlt ein Pflichtpreis, Fehler.
 */

export interface OpenRouterModelEntry {
  id: string;
  context_length?: number;
  supported_parameters?: string[];
  pricing?: Record<string, unknown>;
  /** Reasoning-Eigenschaften der Route laut /models (Befund 2026-11-08: maschinenlesbar) */
  reasoning?: { mandatory?: boolean; supported_efforts?: string[] | null; default_effort?: string; default_enabled?: boolean; supports_max_tokens?: boolean };
}

/**
 * Wie die Route Reasoning steuern lässt (Befund C.6, 2026-11-25; OpenRouter-Doku „Reasoning Tokens“):
 * - `budget`: `/models` meldet `supports_max_tokens`; `reasoning.max_tokens` ist ein Token-Budget.
 * - `effort`: nur Effort-Stufen; OpenRouter übersetzt ein Budget bestenfalls in eine Stufe, Sonnet 5.x ignoriert es.
 *   Eine Stufe ist ein Hinweis an das Modell, keine harte Grenze.
 * - `unknown`: `/models` sagt nichts dazu; der Deckel wird wie bisher als Budget gesendet, Wirkung nicht belegt.
 */
export interface ReasoningRoute {
  control: "budget" | "effort" | "unknown";
  /** Angebotene Stufen; null = alle Stufen des Gateways */
  supported_efforts: string[] | null;
}

export function reasoningRoute(entry: OpenRouterModelEntry): ReasoningRoute {
  const r = entry.reasoning;
  if (!r) return { control: "unknown", supported_efforts: null };
  const efforts = Array.isArray(r.supported_efforts) ? r.supported_efforts : null;
  if (r.supports_max_tokens === true) return { control: "budget", supported_efforts: efforts };
  if ("supported_efforts" in r) return { control: "effort", supported_efforts: efforts };
  return { control: "unknown", supported_efforts: null };
}

export async function fetchModelEntry(baseUrl: string, modelId: string, fetchImpl: typeof fetch = fetch): Promise<OpenRouterModelEntry | null> {
  const r = await fetchImpl(`${baseUrl}/models`);
  if (!r.ok) throw new Error(`/models antwortete HTTP ${r.status}`);
  const body = (await r.json()) as { data?: OpenRouterModelEntry[] };
  return body.data?.find((m) => m.id === modelId) ?? null;
}

/**
 * `maxPromptTokens`: größter Prompt, den ein einzelner Request erreichen kann (z. B. Input-Grenze eines Judges oder
 * größte Input-Hülle einer Aufgabe). Staffeln mit `min_prompt_tokens` darüber sind unerreichbar und zählen nicht.
 * Ohne Angabe zählt jede Staffel.
 */
export function routePriceFromEntry(entry: OpenRouterModelEntry, source: string, retrievedAt: string, maxPromptTokens?: number): RoutePrice {
  const p = entry.pricing ?? {};
  const required = (key: string): number => {
    const v = p[key];
    if (v === undefined || v === null || v === "" || !Number.isFinite(Number(v))) throw new Error(`${entry.id}: Preis „${key}“ fehlt in /models`);
    return Number(v);
  };
  // Preisstaffeln (`overrides`: Uhrzeit, Wochentag, Promptgröße): je Feld der höchste Wert, damit Reservierung und
  // Startregel nie zu niedrig rechnen (Befund Pilot 1, 2026-12-01: DeepSeek werktags zeitweise doppelt).
  // Ausnahme: Staffeln nach Promptgröße, die kein Request erreichen kann (Befund Screen 2026-12-01: Sol ab 272k
  // Prompt-Tokens, Judge-Requests höchstens 20k; die Staffel ließ die Startregel 2,76 statt 1,88 EUR rechnen).
  const reachable = (t: Record<string, unknown>): boolean => {
    const min = Number(t.min_prompt_tokens);
    return maxPromptTokens === undefined || !Number.isFinite(min) || min <= maxPromptTokens;
  };
  const tiers = (Array.isArray(p.overrides) ? (p.overrides as Array<Record<string, unknown>>) : []).filter(reachable);
  const withTiers = (key: string, base: number): number =>
    Math.max(base, ...tiers.map((t) => Number(t[key])).filter((v) => Number.isFinite(v)));
  const optional = (key: string): number | undefined => (p[key] === undefined ? undefined : withTiers(key, Number(p[key])));
  return RoutePrice.parse({
    currency: "USD",
    unit: "per_token",
    input: withTiers("prompt", required("prompt")),
    output: withTiers("completion", required("completion")),
    cache_read: optional("input_cache_read"),
    cache_write: optional("input_cache_write"),
    request_fee: optional("request") ?? 0,
    source,
    retrieved_at: retrievedAt,
  });
}

/**
 * SPEC 12a: Startregel für `thinking: off`. Meldet /models Pflicht-Reasoning oder fehlt `none` unter den Efforts,
 * gilt Non-Thinking als nicht verfügbar; der Lauf startet nicht. Gilt für Kandidaten und Judges.
 * Fehlen die Stufen und ist Reasoning voreingestellt (`default_enabled` nicht false), ebenso (R2, 2026-12-01).
 * Fehlt `reasoning` ganz, denkt die Route nicht; `off` ist dann ohne Wirkung zulässig.
 */
export function thinkingOffBlocker(entry: OpenRouterModelEntry, thinking: "standard" | "off"): string | null {
  if (thinking !== "off" || !entry.reasoning) return null;
  if (entry.reasoning.mandatory === true) return `${entry.id}: Route erlaubt kein Non-Thinking (reasoning.mandatory)`;
  const efforts = entry.reasoning.supported_efforts;
  if (efforts && !efforts.includes("none")) return `${entry.id}: Route erlaubt kein Non-Thinking (kein Effort none)`;
  // Ohne Stufenangabe und mit Reasoning als Voreinstellung ist keine Abschaltung dokumentiert (SPEC 12, R2):
  // Weglassen der Felder ließe die Route weiter denken.
  if (!efforts && entry.reasoning.default_enabled !== false) return `${entry.id}: Route erlaubt kein Non-Thinking (Abschaltung nicht dokumentiert)`;
  return null;
}

export interface OpenRouterEndpoint {
  name?: string;
  provider_name?: string;
  tag?: string;
  pricing?: Record<string, unknown>;
}

/** Endpunkte eines Modells aus dem öffentlichen /models/<id>/endpoints (ohne Schlüssel). */
export async function fetchEndpoints(baseUrl: string, modelId: string, fetchImpl: typeof fetch = fetch): Promise<OpenRouterEndpoint[]> {
  const r = await fetchImpl(`${baseUrl}/models/${modelId}/endpoints`);
  if (!r.ok) throw new Error(`/models/${modelId}/endpoints antwortete HTTP ${r.status}`);
  const body = (await r.json()) as { data?: { endpoints?: OpenRouterEndpoint[] } };
  return body.data?.endpoints ?? [];
}

/**
 * Tarif bei fester Route (`provider_order` ohne Fallback): je Preisfeld der höchste Wert unter den erlaubten
 * Anbietern, damit Reservierung und Startregel nicht zu niedrig rechnen. Fehlt ein genannter Anbieter, Fehler.
 */
export function routePriceForProviders(
  modelId: string,
  endpoints: OpenRouterEndpoint[],
  providers: string[],
  source: string,
  retrievedAt: string,
  maxPromptTokens?: number,
): RoutePrice {
  const norm = (x: string | undefined) => (x ?? "").toLowerCase();
  const matched = providers.map((p) => {
    // Genau der genannte Endpunkt (Tag wie „openai“ oder „google-ai-studio“); Varianten wie „openai/fast“ zählen nicht
    const e = endpoints.find((x) => norm(x.tag) === norm(p)) ?? endpoints.find((x) => norm(x.provider_name) === norm(p));
    if (!e) throw new Error(`${modelId}: Anbieter „${p}“ nicht unter den Endpunkten`);
    return routePriceFromEntry({ id: `${modelId}@${p}`, ...(e.pricing ? { pricing: e.pricing } : {}) }, source, retrievedAt, maxPromptTokens);
  });
  const max = (f: (r: RoutePrice) => number | undefined) => {
    const vals = matched.map(f).filter((v): v is number => v !== undefined);
    return vals.length ? Math.max(...vals) : undefined;
  };
  return RoutePrice.parse({
    currency: "USD",
    unit: "per_token",
    input: max((r) => r.input),
    output: max((r) => r.output),
    cache_read: max((r) => r.cache_read),
    cache_write: max((r) => r.cache_write),
    request_fee: max((r) => r.request_fee) ?? 0,
    source,
    retrieved_at: retrievedAt,
  });
}
