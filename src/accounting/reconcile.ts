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
  price: RoutePrice | ((model: string) => RoutePrice),
  now: () => number = Date.now,
): Promise<ReconcileResult> {
  // Judges haben eigene Tarife (Etappe C.1): Preis je Modell des Requests
  const priceFor = typeof price === "function" ? price : () => price;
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
    const cost = settledCost(usage, priceFor(row.model));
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

/**
 * Abstände der Nachführungsdurchläufe. OpenRouter lieferte in A.4 für die erste Generation eines
 * Laufs über rund 10 s nur 404, spätere sofort (SPEC, Punkt 10); daher gestaffelt bis etwa 75 s.
 * Die Zahl der Versuche bleibt durch MAX_RECONCILE_ATTEMPTS begrenzt.
 */
export const RECONCILE_DELAYS_MS = [0, 15_000, 60_000] as const;

/**
 * Führt offene Requests in gestaffelten Durchläufen nach, bis nichts mehr nachführbar ist oder die
 * Versuche aufgebraucht sind. Für den Abschluss eines Laufs, nicht für den laufenden Trial.
 */
export async function reconcileWithBackoff(
  ledger: Ledger,
  experimentId: string,
  upstream: { baseUrl: string; apiKey: string; fetchImpl?: typeof fetch },
  price: RoutePrice | ((model: string) => RoutePrice),
  opts: { delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<ReconcileResult> {
  const delays = opts.delaysMs ?? RECONCILE_DELAYS_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const settled: string[] = [];
  for (const delay of delays) {
    // Nur warten, wenn es noch einen offenen Fall mit Generation-ID und freien Versuchen gibt
    const open = ledger
      .listPending(experimentId)
      .filter((r) => r.generation_id && r.reconcile_attempts < MAX_RECONCILE_ATTEMPTS);
    if (open.length === 0) break;
    if (delay > 0) await sleep(delay);
    settled.push(...(await reconcilePending(ledger, experimentId, upstream, price, opts.now)).settled);
  }
  return { settled, stillPending: ledger.listPending(experimentId).map((r) => r.request_id) };
}
