import { createHash } from "node:crypto";
import { referenceInputTokens } from "./tokenizer.ts";

/**
 * Inkrementelle Inputschätzung (Konzept 1.5, 7.4 Punkt 2; ab v0.2.0 die einzige entscheidende Regel; v0.1.3 Schattenbetrieb).
 *
 * Für einen Folge-Request derselben Unterhaltung (Trial + Stufe) hat der Anbieter den bisherigen Verlauf schon
 * gezählt: nativer Input des vorherigen Requests plus dessen nativer Output (inklusive Reasoning) ist der Teil, den
 * der neue Request wiederholt. Geschätzt wird nur der neue Teil, mit demselben Faktor wie die volle Schätzung:
 *
 *   inkrementell = nativer Input(vorher) + nativer Output(vorher) + ⌈Faktor × Referenz(Nachrichten nach der Antwort)⌉ + Zuschlag
 *
 * Der feste Aufschlag je Request (v0.1.2) wird nicht addiert: Er steckt im nativen Input des vorherigen Requests.
 * Der Sicherheitszuschlag (v0.2.0) gilt nur für Fortsetzungen, für alle Modelle gleich (kein Profilfeld).
 * Der Proxy speichert dafür nur Hashes und Request-IDs, keine Inhalte.
 */

/** Welche Schätzung entschied; in Kostenbüchern ab v0.2.0 immer `incremental`, `full` nur in Läufen v0.1.3/v0.1.4. */
export type EstimateGate = "full" | "incremental";

/**
 * Fester Sicherheitszuschlag je Fortsetzung in Token (v0.2.0, Konzept 1.5, 7.4 Punkt 2; Freigabe Tobias 2026-12-23).
 * Kleinste Reserve in den vier Prüfläufen 48–58 Token; 256 verschieben die Inputgrenze um 0,1–0,6 % und summieren sich
 * nicht über Turns, weil jede Schätzung wieder vom nativen Verbrauch ausgeht. Setzung, kein Messergebnis.
 */
export const CONTINUATION_MARGIN_TOKENS = 256;

/** `continuation`: inkrementell geschätzt; sonst der Grund, aus dem die volle Schätzung gilt. */
export type EstimateReason = "continuation" | "first" | "prefix_mismatch" | "no_assistant" | "fields_changed" | "previous_unsettled";

export const FALLBACK_REASONS: readonly EstimateReason[] = ["first", "prefix_mismatch", "no_assistant", "fields_changed", "previous_unsettled"];

/** Was der Proxy je Unterhaltung vom letzten gesendeten Request behält. */
export interface ConversationState {
  request_id: string;
  message_hashes: string[];
  fields_hash: string;
}

/** Abgerechnete Werte eines Requests, soweit für die Basis nötig (aus dem Kostenbuch). */
export interface BaseRow {
  status: string;
  cost_source: string;
  input_tokens: number | null;
  output_tokens: number | null;
}

/** Felder außer `messages`, die den Input des Requests beeinflussen; ändert sich eines, gilt die volle Schätzung. */
export const INPUT_FIELDS = ["tools", "tool_choice", "response_format"] as const;

/** JSON mit rekursiv sortierten Schlüsseln, damit gleiche Inhalte unabhängig von der Schlüsselreihenfolge gleich hashen. */
export function canonicalJson(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function messageHashes(body: Record<string, unknown>): string[] {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages.map((m) => sha256(canonicalJson(m)));
}

export function fieldsHash(body: Record<string, unknown>): string {
  return sha256(canonicalJson(Object.fromEntries(INPUT_FIELDS.map((k) => [k, body[k] ?? null]))));
}

/** Schlüssel der Unterhaltung: Trial plus Stufe (A1: `x-t01-stage-id`); ohne Stufe leer. */
export function conversationKey(trialId: string, stageId: string | null): string {
  return `${trialId}\u0000${stageId ?? ""}`;
}

export interface IncrementalPlan {
  reason: EstimateReason;
  /** Nur bei `continuation`: Basisrequest und dessen native Werte */
  base_request_id: string | null;
  base_input_tokens: number | null;
  base_output_tokens: number | null;
  /** Referenz der neuen Nachrichten (nach der Antwort); null ohne Fortsetzung */
  new_ref_tokens: number | null;
}

/**
 * Prüft die vier Bedingungen einer Fortsetzung (Plan v0.1.3, Abschnitt 1):
 * 1. Die ersten k Nachrichten sind genau die k Nachrichten des vorherigen Requests.
 * 2. Nachricht k+1 ist eine Assistant-Nachricht (die Antwort auf den vorherigen Request).
 * 3. Die übrigen inputwirksamen Felder sind unverändert.
 * 4. Der vorherige Request ist mit nativer Usage abgerechnet.
 */
export function planIncremental(
  prev: ConversationState | undefined,
  body: Record<string, unknown>,
  hashes: string[],
  fields: string,
  baseRow: (requestId: string) => BaseRow | undefined,
): IncrementalPlan {
  const none = (reason: EstimateReason): IncrementalPlan => ({ reason, base_request_id: null, base_input_tokens: null, base_output_tokens: null, new_ref_tokens: null });
  if (!prev) return none("first");
  const k = prev.message_hashes.length;
  if (hashes.length < k || prev.message_hashes.some((h, i) => hashes[i] !== h)) return none("prefix_mismatch");
  const messages = body.messages as Array<Record<string, unknown>>;
  if (hashes.length <= k || messages[k]?.role !== "assistant") return none("no_assistant");
  if (fields !== prev.fields_hash) return none("fields_changed");
  const base = baseRow(prev.request_id);
  if (!base || base.status !== "settled" || !["measured", "calculated"].includes(base.cost_source) || base.input_tokens === null || base.output_tokens === null) {
    return none("previous_unsettled");
  }
  return {
    reason: "continuation",
    base_request_id: prev.request_id,
    base_input_tokens: base.input_tokens,
    base_output_tokens: base.output_tokens,
    new_ref_tokens: referenceInputTokens({ messages: messages.slice(k + 1) }),
  };
}

/** Inkrementelle Schätzung aus ihren Teilen; bei Rückfall gilt die volle Schätzung (ohne Zuschlag). */
export function incrementalEstimate(plan: IncrementalPlan, factor: number, estFull: number, margin = CONTINUATION_MARGIN_TOKENS): number {
  if (plan.reason !== "continuation") return estFull;
  return plan.base_input_tokens! + plan.base_output_tokens! + Math.ceil(plan.new_ref_tokens! * factor) + margin;
}

/** Zuschlag, der in einer Schätzung steckt: bei Fortsetzung der Runnerwert, sonst 0. */
export function marginFor(plan: IncrementalPlan, margin = CONTINUATION_MARGIN_TOKENS): number {
  return plan.reason === "continuation" ? margin : 0;
}
