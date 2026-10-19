import { Tiktoken } from "js-tiktoken/lite";
import o200k_base from "js-tiktoken/ranks/o200k_base";

let encoder: Tiktoken | null = null;

/** Referenzzählung mit o200k_base (Konzept 7.4 Punkt 2). */
export function countReferenceTokens(text: string): number {
  encoder ??= new Tiktoken(o200k_base);
  return encoder.encode(text).length;
}

/**
 * Geschätzter Input eines Requests: o200k_base über Nachrichten und Toolschemata als JSON,
 * multipliziert mit dem Profilfaktor. Die JSON-Syntax zählt mit; das macht die Schätzung
 * etwas größer, nie kleiner. Ergebnis ist eine Schätzung, keine garantierte Obergrenze.
 */
export function estimateInputTokens(body: { messages?: unknown; tools?: unknown }, factor: number): number {
  const text = JSON.stringify({ messages: body.messages ?? [], tools: body.tools ?? [] });
  return Math.ceil(countReferenceTokens(text) * factor);
}
