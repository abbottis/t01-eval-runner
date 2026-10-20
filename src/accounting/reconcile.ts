import type { RoutePrice } from "../../contracts/index.ts";
import type { Ledger } from "./ledger.ts";
import { normalizeOpenRouterGeneration, settledCost } from "./usage.ts";

/** Begrenzte Nachführung: höchstens so viele Abrufversuche je offenem Request (Konzept 8.1). */
export const MAX_RECONCILE_ATTEMPTS = 3;

export interface ReconcileResult {
  settled: string[];
  /** Ohne Generation-ID oder ohne abrufbare Schlussabrechnung bleibt der Fall offen. */
  stillPending: string[];
}

/**
 * Führt offene Requests über den OpenRouter-Generation-Endpoint nach. Erzeugt nie eine neue
 * Modellantwort und keinen neuen kostenpflichtigen Request.
 */
export async function reconcilePending(
  ledger: Ledger,
  experimentId: string,
  upstream: { baseUrl: string; apiKey: string; fetchImpl?: typeof fetch },
  price: RoutePrice,
  now: () => number = Date.now,
): Promise<ReconcileResult> {
  const fetchImpl = upstream.fetchImpl ?? fetch;
  const result: ReconcileResult = { settled: [], stillPending: [] };
  for (const row of ledger.listPending(experimentId)) {
    if (!row.generation_id || row.reconcile_attempts >= MAX_RECONCILE_ATTEMPTS) {
      result.stillPending.push(row.request_id);
      continue;
    }
    ledger.noteReconcileAttempt(row.request_id);
    let usage = null;
    let raw: unknown = null;
    try {
      const r = await fetchImpl(`${upstream.baseUrl}/generation?id=${encodeURIComponent(row.generation_id)}`, {
        headers: { authorization: `Bearer ${upstream.apiKey}` },
      });
      if (r.ok) {
        raw = await r.json();
        usage = normalizeOpenRouterGeneration(raw);
      }
    } catch {
      /* Netzfehler: bleibt offen, nächster Versuch später */
    }
    if (!usage) {
      result.stillPending.push(row.request_id);
      continue;
    }
    const cost = settledCost(usage, price);
    ledger.settle(row.request_id, {
      usage,
      cost_nano: cost.nano,
      cost_source: cost.source as "measured" | "calculated",
      generation_id: row.generation_id,
      raw_usage: raw,
      now_ms: now(),
    });
    result.settled.push(row.request_id);
  }
  return result;
}
