import type { ReasoningRoute } from "../provider/openrouter-models.ts";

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

/**
 * Anteil des Outputs, den OpenRouter einer Effort-Stufe zuordnet (Doku „Reasoning Tokens“): Grundlage, um einen
 * Deckel auf Routen ohne Token-Budget in eine Stufe zu übersetzen. Reihenfolge: absteigend.
 */
export const EFFORT_SHARES: ReadonlyArray<readonly [string, number]> = [
  ["xhigh", 0.95],
  ["high", 0.8],
  ["medium", 0.5],
  ["low", 0.2],
  ["minimal", 0.1],
];

/**
 * Höchste Stufe, deren Anteil den Deckel nicht übersteigt (0,5 → medium), beschränkt auf die Stufen der Route.
 * Bietet die Route keine solche Stufe an, die niedrigste angebotene (ohne `none`).
 */
export function effortForShare(share: number, supported: string[] | null): string {
  const offered = EFFORT_SHARES.filter(([e]) => supported === null || supported.includes(e));
  if (offered.length === 0) return "low";
  return (offered.find(([, s]) => s <= share + 1e-9) ?? offered[offered.length - 1]!)[0];
}

/** Standardanteil für den Reasoning-Deckel, wenn das Manifest keinen nennt (Entscheidung Tobias, 2026-11-08). */
export const DEFAULT_REASONING_SHARE = 0.5;

/**
 * Reasoning-Deckel je Request (SPEC, Punkt 12): Bei `standard` begrenzt `reasoning.max_tokens` das Reasoning auf
 * einen Anteil des tatsächlich gesendeten `max_tokens`, damit Reasoning den Inhalt nicht verdrängt (Befund A1,
 * 2026-11-08). OpenRouter nimmt entweder `effort` oder `max_tokens`; der Deckel hat Vorrang, ein Effort wird
 * entfernt und vermerkt. Bei `off` wird nichts gesetzt.
 */
export function applyReasoningCap(
  body: Record<string, unknown>,
  maxTokens: number,
  share: number | undefined,
  policy: ThinkingPolicy,
  notes: string[],
  route?: ReasoningRoute,
): void {
  if (policy.mode === "off" || share === undefined) return;
  const { effort, max_tokens: _budget, ...rest } = typeof body.reasoning === "object" && body.reasoning !== null ? (body.reasoning as Record<string, unknown>) : {};
  if (route?.control === "effort") {
    // Route ohne Token-Budget: ausdrücklich eine Stufe senden (Profil, sonst aus dem Anteil), statt ein Budget,
    // das OpenRouter umdeuten oder ignorieren würde. Nicht verbindlich, daher im Bericht ausgewiesen.
    const level = policy.effort ?? effortForShare(share, route.supported_efforts);
    body.reasoning = { ...rest, effort: level };
    notes.push(`reasoning.effort=${level} (Stufe statt Deckel, Route ohne Token-Budget)`);
    return;
  }
  const cap = Math.max(1, Math.floor(maxTokens * share));
  body.reasoning = { ...rest, max_tokens: cap };
  notes.push(effort !== undefined ? `reasoning.effort→reasoning.max_tokens=${cap} (Deckel)` : `reasoning.max_tokens=${cap} (Deckel)`);
}

export function applyThinking(body: Record<string, unknown>, input: Record<string, unknown>, policy: ThinkingPolicy, notes: string[], route?: ReasoningRoute): void {
  const clientEffort = typeof input.reasoning_effort === "string" ? input.reasoning_effort : undefined;
  if (policy.mode === "off") {
    if ("reasoning" in body) {
      delete body.reasoning;
      notes.push("reasoning (thinking off)");
    }
    // Abschaltung ausdrücklich senden, wo die Route die Stufe `none` anbietet (SPEC 12, R2): Weglassen allein lässt
    // Routen mit default_enabled weiter denken.
    if (route?.supported_efforts?.includes("none")) {
      body.reasoning = { effort: "none" };
      notes.push("reasoning.effort=none (thinking off)");
    }
    return;
  }
  const effort = policy.effort ?? clientEffort;
  if (effort === undefined) return;
  const existing = typeof body.reasoning === "object" && body.reasoning !== null ? (body.reasoning as Record<string, unknown>) : {};
  body.reasoning = { ...existing, effort };
  notes.push(policy.effort !== undefined ? "reasoning.effort (Profil)" : "reasoning_effort→reasoning.effort");
}
