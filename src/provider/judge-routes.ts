import type { JudgePair, RoutePrice } from "../../contracts/index.ts";
import { fetchEndpoints, fetchModelEntry, routePriceForProviders, routePriceFromEntry, thinkingOffBlocker } from "./openrouter-models.ts";

/**
 * Tarife und Startprüfungen für das Judge-Paar (C.1/C.3): bei fester Route (`provider_order`) der Preis dieser
 * Endpunkte, sonst der Modellpreis aus /models; `thinking: off` nur, wenn die Route Non-Thinking erlaubt (SPEC 12a).
 * Fehlt ein Tarif, bleibt der Judge ohne Preis und die Startregel lehnt ab.
 */
export async function resolveJudgeRoutes(baseUrl: string, pair: JudgePair | undefined, fetchImpl: typeof fetch = fetch): Promise<{ prices: Record<string, RoutePrice>; blockers: string[] }> {
  const prices: Record<string, RoutePrice> = {};
  const blockers: string[] = [];
  const at = new Date().toISOString();
  for (const j of pair?.judges ?? []) {
    try {
      const entry = await fetchModelEntry(baseUrl, j.model, fetchImpl);
      if (!entry) {
        blockers.push(`Judge ${j.judge_id}: Modell ${j.model} nicht in /models`);
        continue;
      }
      const off = thinkingOffBlocker(entry, j.thinking);
      if (off) blockers.push(`Judge ${j.judge_id}: ${off}`);
      prices[j.judge_id] = j.provider_order
        ? routePriceForProviders(j.model, await fetchEndpoints(baseUrl, j.model, fetchImpl), j.provider_order, `${baseUrl}/models/${j.model}/endpoints (${j.provider_order.join(", ")})`, at, j.limits.max_input_tokens)
        : routePriceFromEntry(entry, `${baseUrl}/models`, at, j.limits.max_input_tokens);
    } catch (e) {
      blockers.push(`Judge ${j.judge_id}: ${(e as Error).message}`);
    }
  }
  return { prices, blockers };
}
