/**
 * Parameterfilter für OpenRouter Chat Completions (Konzept 3.1: nur bekannte Felder gezielt behandeln).
 * Alles, was nicht ausdrücklich erlaubt ist, wird entfernt und im Kostenbuch vermerkt.
 * `reasoning`-Felder und Nachrichteninhalte (inkl. `reasoning_details`) werden unverändert weitergereicht.
 */
const ALLOWED = new Set([
  "messages",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "max_tokens",
  "temperature",
  "top_p",
  "stop",
  "seed",
  "response_format",
  "stream",
  "stream_options",
  "reasoning",
]);

/**
 * Felder, die der Proxy selbst setzt oder die Routing, Fallback oder Abrechnung verändern würden
 * (Abnahmetest 14: kein Fallback-Modell, keine andere Route; Abnahmetest 36: Modell nicht wählbar).
 */
const PROXY_OWNED = new Set(["model", "models", "provider", "route", "transforms", "usage", "user", "max_completion_tokens"]);

export interface FilteredBody {
  body: Record<string, unknown>;
  dropped: string[];
  requestedMaxTokens: number | null;
}

export function filterChatBody(input: Record<string, unknown>): FilteredBody {
  const body: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(input)) {
    if (ALLOWED.has(k)) body[k] = v;
    // model und max_completion_tokens sind erwartbar und werden vom Proxy ersetzt, nicht als Auffälligkeit vermerkt
    else if (k !== "model" && k !== "max_completion_tokens") dropped.push(PROXY_OWNED.has(k) ? `${k} (proxy-owned)` : k);
  }
  const requested = [input.max_tokens, input.max_completion_tokens].find((v) => typeof v === "number" && v > 0);
  return { body, dropped, requestedMaxTokens: (requested as number | undefined) ?? null };
}

/**
 * Thinking-Vorgabe aus dem Modellprofil (contracts/profile.ts: `thinking`, `thinking_effort`).
 * - `off`: Non-Thinking-Profil. Der Proxy sendet keine Reasoning-Felder des Clients weiter.
 * - `standard`: Thinking wie von der Route vorgesehen. Ein expliziter Profil-Effort hat Vorrang;
 *   sonst wird `reasoning_effort` des Clients (OpenAI-Stil, z. B. von Pi) auf OpenRouters
 *   `reasoning.effort` übersetzt (SPEC, offener Punkt 9).
 */
export interface ThinkingPolicy {
  mode: "standard" | "off";
  effort?: string;
}

export function applyThinking(body: Record<string, unknown>, input: Record<string, unknown>, policy: ThinkingPolicy, notes: string[]): void {
  const clientEffort = typeof input.reasoning_effort === "string" ? input.reasoning_effort : undefined;
  if (policy.mode === "off") {
    if ("reasoning" in body) {
      delete body.reasoning;
      notes.push("reasoning (thinking off)");
    }
    return;
  }
  const effort = policy.effort ?? clientEffort;
  if (effort === undefined) return;
  const existing = typeof body.reasoning === "object" && body.reasoning !== null ? (body.reasoning as Record<string, unknown>) : {};
  body.reasoning = { ...existing, effort };
  notes.push(policy.effort !== undefined ? "reasoning.effort (Profil)" : "reasoning_effort→reasoning.effort");
}
