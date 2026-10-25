import type { Ledger, RequestRow } from "./ledger.ts";
import { nanoToUsd } from "./money.ts";
import { type NormalizedUsage, normalizeOpenRouterGeneration } from "./usage.ts";

/**
 * Stichprobenabgleich abgerechneter Requests gegen den OpenRouter-Generation-Endpoint (SPEC, Punkt 10).
 *
 * Nur lesend: das Kostenbuch bleibt unverändert, es entsteht keine Modellantwort und kein
 * kostenpflichtiger Request. Geprüft werden der erste Request des Laufs (in A.4 lieferte gerade er
 * zunächst 404), der letzte und einer aus der Mitte. Je Request gestaffelte Abrufe bis zur ersten Antwort.
 */

/** Abrufabstände je Request, zusammen rund 50 s. */
export const GENERATION_CHECK_DELAYS_MS = [0, 5_000, 15_000, 30_000] as const;
export const GENERATION_CHECK_SAMPLE = 3;

export interface GenerationAttempt {
  attempt: number;
  http_status: number | null;
  /** Fehlername bei Netzfehlern, sonst null; nie Antwortinhalt */
  error: string | null;
}

export interface GenerationCheckRow {
  request_id: string;
  generation_id: string;
  /** Position im Lauf, 1-basiert */
  position: number;
  attempts: GenerationAttempt[];
  /** Erster Versuch mit HTTP 200, sonst null */
  available_after_attempt: number | null;
  ledger: { input_tokens: number | null; output_tokens: number | null; cost_usd: number | null };
  generation: Pick<NormalizedUsage, "input_tokens" | "output_tokens" | "cost_usd"> | null;
  tokens_match: boolean | null;
  /** Relative Kostenabweichung Kostenbuch gegen Generation, falls beide Werte vorliegen */
  cost_deviation: number | null;
}

export interface GenerationCheckResult {
  checked: number;
  matched: number;
  mismatched: number;
  unavailable: number;
  /** Zahl der Requests, deren erster Abruf kein 200 lieferte (SPEC 10) */
  first_attempt_not_found: number;
  rows: GenerationCheckRow[];
}

/** Erster, mittlerer und letzter abgerechneter Request mit Generation-ID, ohne Doppelungen. */
export function pickSample(rows: RequestRow[], size = GENERATION_CHECK_SAMPLE): Array<{ row: RequestRow; position: number }> {
  const eligible = rows.map((row, i) => ({ row, position: i + 1 })).filter((r) => r.row.status === "settled" && r.row.generation_id);
  if (eligible.length <= size) return eligible;
  const idx = new Set([0, eligible.length - 1, Math.floor((eligible.length - 1) / 2)]);
  for (let i = 1; idx.size < size && i < eligible.length; i++) idx.add(i);
  return [...idx].sort((a, b) => a - b).map((i) => eligible[i]!);
}

export async function checkGenerations(
  ledger: Ledger,
  experimentId: string,
  upstream: { baseUrl: string; apiKey: string; fetchImpl?: typeof fetch },
  opts: { delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void>; sampleSize?: number } = {},
): Promise<GenerationCheckResult> {
  const fetchImpl = upstream.fetchImpl ?? fetch;
  const delays = opts.delaysMs ?? GENERATION_CHECK_DELAYS_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const rows: GenerationCheckRow[] = [];

  for (const { row, position } of pickSample(ledger.listRequests(experimentId), opts.sampleSize)) {
    const attempts: GenerationAttempt[] = [];
    let gen: NormalizedUsage | null = null;
    for (const [i, delay] of delays.entries()) {
      if (delay > 0) await sleep(delay);
      try {
        const r = await fetchImpl(`${upstream.baseUrl}/generation?id=${encodeURIComponent(row.generation_id!)}`, {
          headers: { authorization: `Bearer ${upstream.apiKey}` },
        });
        attempts.push({ attempt: i + 1, http_status: r.status, error: null });
        if (r.ok) {
          gen = normalizeOpenRouterGeneration(await r.json());
          break;
        }
        await r.body?.cancel();
      } catch (e) {
        attempts.push({ attempt: i + 1, http_status: null, error: (e as Error).name });
      }
    }
    const ledgerCost = row.cost_nano === null ? null : nanoToUsd(row.cost_nano);
    rows.push({
      request_id: row.request_id,
      generation_id: row.generation_id!,
      position,
      attempts,
      available_after_attempt: attempts.find((a) => a.http_status === 200)?.attempt ?? null,
      ledger: { input_tokens: row.input_tokens, output_tokens: row.output_tokens, cost_usd: ledgerCost },
      generation: gen ? { input_tokens: gen.input_tokens, output_tokens: gen.output_tokens, cost_usd: gen.cost_usd } : null,
      tokens_match: gen ? gen.input_tokens === row.input_tokens && gen.output_tokens === row.output_tokens : null,
      cost_deviation: gen?.cost_usd && ledgerCost !== null ? (ledgerCost - gen.cost_usd) / gen.cost_usd : null,
    });
  }

  return {
    checked: rows.length,
    matched: rows.filter((r) => r.tokens_match === true).length,
    mismatched: rows.filter((r) => r.tokens_match === false).length,
    unavailable: rows.filter((r) => r.generation === null).length,
    first_attempt_not_found: rows.filter((r) => r.attempts[0]?.http_status !== 200).length,
    rows,
  };
}
