import { Tiktoken } from "js-tiktoken/lite";
import o200k_base from "js-tiktoken/ranks/o200k_base";

let encoder: Tiktoken | null = null;

/** Referenzzählung mit o200k_base (Konzept 7.4 Punkt 2). */
export function countReferenceTokens(text: string): number {
  encoder ??= new Tiktoken(o200k_base);
  return encoder.encode(text).length;
}

/**
 * Fester Aufschlag in Referenztokens je Nachricht bzw. je Tooldefinition, vor dem Profilfaktor.
 * Provider rendern Nachrichten und vor allem Toolschemata mit Chat-Templates (Rollenmarker,
 * Beschreibungen, Schemaprosa), die o200k_base über das JSON nicht sieht (SPEC, offener Punkt 4).
 *
 * Kalibrierung an EINEM Messpunkt (A.4, 2026-10-20, minimax/minimax-m3.1-flash:free):
 * erster Pi-Request mit 2 Nachrichten (System, Nutzer) und 4 Tools: o200k 717, nativ 1164.
 * Ohne Aufschlag: 717 × 1,5 = 1076 < 1164 (Stopp). Nötig wären 776 Referenztokens (+59).
 * Gewählt: 10 je Nachricht, 50 je Tool → (717 + 20 + 200) × 1,5 = 1406, rund 21 % über nativ.
 * Mit weiteren Routen und Messungen nachkalibrieren; bis dahin vorläufig.
 */
export const INPUT_OVERHEAD_PER_MESSAGE = 10;
export const INPUT_OVERHEAD_PER_TOOL = 50;

/**
 * Geschätzter Input eines Requests: o200k_base über Nachrichten und Toolschemata als JSON plus
 * fester Aufschlag je Nachricht und Tool, multipliziert mit dem Profilfaktor. Ergebnis ist eine
 * Schätzung, keine garantierte Obergrenze; liegt der native Wert darüber, stoppt der Proxy das Experiment.
 */
export function estimateInputTokens(body: { messages?: unknown; tools?: unknown }, factor: number): number {
  return Math.ceil(referenceInputTokens(body) * factor);
}

/** Referenzwert eines Requests vor dem Faktor: o200k_base über Nachrichten und Tools plus fester Aufschlag. */
export function referenceInputTokens(body: { messages?: unknown; tools?: unknown }): number {
  const messages = Array.isArray(body.messages) ? body.messages.length : 0;
  const tools = Array.isArray(body.tools) ? body.tools.length : 0;
  const text = JSON.stringify({ messages: body.messages ?? [], tools: body.tools ?? [] });
  return countReferenceTokens(text) + messages * INPUT_OVERHEAD_PER_MESSAGE + tools * INPUT_OVERHEAD_PER_TOOL;
}

/**
 * Inputschätzung aus einem schon gezählten Referenzwert (Konzept 7.4 Punkt 2, Aufschlag ab v0.1.2):
 * Referenz × Faktor plus fester Aufschlag je Request, aufgerundet. Aufschlag 0 ergibt exakt die Schätzung bis v0.1.1.
 */
export function estimateFromReference(refInput: number, factor: number, offset = 0): number {
  return Math.ceil(refInput * factor + offset);
}
