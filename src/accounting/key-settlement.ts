import { nanoToUsd, usdToNano } from "./money.ts";
import type { RequestRow } from "./ledger.ts";

/**
 * Schlussabrechnung offener Requests über den Verbrauch eines exklusiven Keys (v0.3.0, Konzept 1.6, 7.4 Punkt 6).
 *
 * Ein Request ohne Generation-ID (Antwort nie erhalten, Trial-Deadline) bleibt sonst mit seinem reservierten
 * Höchstbetrag offen und verhindert nach 7.4 „Vor der Verify-Fortsetzung“ den Verify. Ist der Key genau diesem
 * Experiment zugeordnet, ist sein vom Provider gemeldeter Gesamtverbrauch die abrufbare Schlussabrechnung:
 * Rest = Key-Verbrauch − Summe aller abgerechneten Requests des Experiments.
 *
 * Bedingungen (sonst keine Buchung, Begründung im Ergebnis):
 * - Der Betreiber bestätigt die Exklusivität des Keys ausdrücklich.
 * - Der letzte Request liegt mindestens 30 Minuten zurück (serverseitig nachlaufende Requests).
 * - Kein BYOK-Verbrauch auf dem Key.
 * - 0 ≤ Rest ≤ Summe der offenen Reservierungen (kleine Rundungsdifferenz unter null zählt als 0).
 *
 * Verteilung: im Verhältnis der Reservierungen, ganzzahlig in Nano-USD; der Rundungsrest geht an den Request mit
 * der größten Reservierung. Die Summe ist gemessen, die Verteilung eine Zuordnungsregel.
 * Rein rechnerisch; der Abruf des Key-Verbrauchs liegt in `fetchKeyUsage`.
 */

/** Mindestabstand zum letzten Request, bevor der Key-Verbrauch als abgeschlossen gilt (Konzept 1.6, 7.4 Punkt 6) */
export const KEY_RESIDUAL_MIN_WAIT_MS = 30 * 60_000;

/** Rundungstoleranz der Providerangabe: ein Rest bis 1 Mikro-USD unter null gilt als 0 */
export const KEY_RESIDUAL_TOLERANCE_NANO = 1_000;

export interface KeyUsage {
  /** Gesamtverbrauch des Keys in USD laut Provider (`data.usage`) */
  usage_usd: number;
  /** BYOK-Verbrauch in USD (`data.byok_usage`); null, wenn der Provider ihn nicht meldet */
  byok_usage_usd: number | null;
}

export interface SettlementAllocation {
  request_id: string;
  trial_id: string;
  task_id: string;
  role: string;
  reserved_nano: number;
  cost_nano: number;
}

export interface SettlementPlan {
  ok: boolean;
  reasons: string[];
  experiment_id: string;
  key_usage_nano: number;
  settled_nano: number;
  open_reserved_nano: number;
  residual_nano: number;
  open_requests: number;
  last_activity_ms: number | null;
  allocations: SettlementAllocation[];
}

export function planKeyResidual(
  experimentId: string,
  requests: ReadonlyArray<RequestRow>,
  key: KeyUsage,
  opts: { now_ms: number; key_exclusive: boolean; last_activity_ms: number | null; min_wait_ms?: number },
): SettlementPlan {
  const settled = requests.filter((r) => r.status === "settled");
  const open = requests.filter((r) => r.status !== "settled");
  const settledNano = settled.reduce((s, r) => s + (r.cost_nano ?? 0), 0);
  const openNano = open.reduce((s, r) => s + r.reserved_nano, 0);
  const keyNano = usdToNano(key.usage_usd);
  let residual = keyNano - settledNano;
  const reasons: string[] = [];
  if (!opts.key_exclusive) reasons.push("Exklusivität des Keys nicht bestätigt (--key-exclusive)");
  if (open.length === 0) reasons.push("keine offenen Requests");
  const wait = opts.min_wait_ms ?? KEY_RESIDUAL_MIN_WAIT_MS;
  if (opts.last_activity_ms !== null && opts.now_ms - opts.last_activity_ms < wait) {
    const left = Math.ceil((wait - (opts.now_ms - opts.last_activity_ms)) / 60_000);
    reasons.push(`letzter Request liegt weniger als ${wait / 60_000} Minuten zurück (noch ${left} Minuten warten)`);
  }
  if (key.byok_usage_usd !== null && key.byok_usage_usd > 0) reasons.push("Key hat BYOK-Verbrauch; Rest nicht eindeutig");
  if (residual < 0 && residual >= -KEY_RESIDUAL_TOLERANCE_NANO) residual = 0;
  if (residual < 0) reasons.push(`Key-Verbrauch ${nanoToUsd(keyNano)} USD liegt unter der abgerechneten Summe ${nanoToUsd(settledNano)} USD`);
  if (residual > openNano) reasons.push(`Rest ${nanoToUsd(residual)} USD liegt über den offenen Reservierungen ${nanoToUsd(openNano)} USD (Key nicht exklusiv oder Buchung fehlt)`);

  const ok = reasons.length === 0;
  const allocations: SettlementAllocation[] = ok ? allocate(open, residual) : [];
  return {
    ok,
    reasons,
    experiment_id: experimentId,
    key_usage_nano: keyNano,
    settled_nano: settledNano,
    open_reserved_nano: openNano,
    residual_nano: residual,
    open_requests: open.length,
    last_activity_ms: opts.last_activity_ms,
    allocations,
  };
}

/** Verteilung im Verhältnis der Reservierungen; Summe exakt gleich dem Rest. */
function allocate(open: ReadonlyArray<RequestRow>, residual: number): SettlementAllocation[] {
  const total = open.reduce((s, r) => s + r.reserved_nano, 0);
  const out = open.map((r) => ({
    request_id: r.request_id,
    trial_id: r.trial_id,
    task_id: r.task_id,
    role: r.role,
    reserved_nano: r.reserved_nano,
    cost_nano: total > 0 ? Math.floor((residual * r.reserved_nano) / total) : 0,
  }));
  const rest = residual - out.reduce((s, a) => s + a.cost_nano, 0);
  if (rest !== 0 && out.length) {
    const max = out.reduce((a, b) => (b.reserved_nano > a.reserved_nano ? b : a));
    max.cost_nano += rest;
  }
  return out;
}

/** Key-Verbrauch über GET /key (OpenRouter); wirft bei Fehler, ohne Zahlen oder Schlüssel in der Meldung. */
export async function fetchKeyUsage(baseUrl: string, apiKey: string, fetchImpl: typeof fetch = fetch): Promise<KeyUsage> {
  const r = await fetchImpl(`${baseUrl}/key`, { headers: { authorization: `Bearer ${apiKey}` } });
  if (!r.ok) throw new Error(`Schlüsselabfrage über ${baseUrl}/key antwortete HTTP ${r.status}`);
  const body = (await r.json().catch(() => null)) as { data?: { usage?: unknown; byok_usage?: unknown } } | null;
  const usage = body?.data?.usage;
  if (typeof usage !== "number" || !Number.isFinite(usage) || usage < 0) throw new Error(`Schlüsselabfrage über ${baseUrl}/key lieferte keinen Verbrauch`);
  const byok = body?.data?.byok_usage;
  return { usage_usd: usage, byok_usage_usd: typeof byok === "number" ? byok : null };
}

/** Vermerk an jedem abgerechneten Request (Spalte error), damit die Herkunft im Kostenbuch selbst steht */
export function settlementNote(createdAt: string): string {
  return `Schlussabrechnung über Key-Restverbrauch ${createdAt} (Konzept 1.6, 7.4 Punkt 6), Tokens unbekannt`;
}
