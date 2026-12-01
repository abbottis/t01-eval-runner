// Etappe D (2026-12-01): feste Kandidatenroute (R1), ausdrückliche Abschaltung bei thinking off (R2) und
// Verlaufszählung für Abnahmetest 37 (R3). Alle Antworten simuliert.
import { afterEach, describe, expect, it } from "vitest";
import { Profile } from "../contracts/index.ts";
import { type OpenRouterModelEntry, routePriceForProviders, routePriceFromEntry, thinkingOffBlocker } from "../src/provider/openrouter-models.ts";
import { reasoningHistory } from "../src/proxy/server.ts";
import { createHarness, type Harness, MSG } from "./fakes/harness.ts";
import { parse } from "yaml";
import { readFile } from "node:fs/promises";

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };

describe("R1 feste Kandidatenroute", () => {
  it("Profil nimmt provider_order an und lehnt eine leere Liste ab", async () => {
    const base = parse(await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8"));
    expect(Profile.parse({ ...base, model: { ...base.model, provider_order: ["deepseek"] } }).model.provider_order).toEqual(["deepseek"]);
    expect(() => Profile.parse({ ...base, model: { ...base.model, provider_order: [] } })).toThrow();
    expect(Profile.parse(base).model.provider_order).toBeUndefined();
  });

  it("Kandidat mit Route: Proxy sendet provider.order ohne Fallback und hält den Anbieter der Antwort fest", async () => {
    h = await createHarness();
    const token = h.addTrial({ providerOrder: ["deepseek"] });
    h.fake.enqueue({ kind: "json", id: "g-r1", usage, provider: "DeepSeek" });
    await h.chat(token, { ...MSG, max_tokens: 20 });
    expect(h.fake.requests[0]!.body.provider).toEqual({ order: ["deepseek"], allow_fallbacks: false });
    expect(h.ledger.listRequests(h.experimentId)[0]!.upstream_provider).toBe("DeepSeek");
  });

  it("Kandidat ohne Route: kein provider-Feld, Anbieter aus dem Stream", async () => {
    h = await createHarness();
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream", id: "g-r1s", usage, provider: "Sail Research" });
    await (await h.chat(token, { ...MSG, max_tokens: 20, stream: true })).text();
    expect(h.fake.requests[0]!.body).not.toHaveProperty("provider");
    expect(h.ledger.listRequests(h.experimentId)[0]!.upstream_provider).toBe("Sail Research");
  });
});

describe("R2 Non-Thinking schaltet ausdrücklich ab", () => {
  async function off(supported: string[] | null) {
    h = await createHarness({ thinking: { mode: "off" } });
    const token = h.addTrial({ reasoningShare: 0.5, reasoningRoute: { control: "effort", supported_efforts: supported } });
    h.fake.enqueue({ kind: "json", id: "g-off", usage });
    await h.chat(token, { ...MSG, max_tokens: 4000, reasoning_effort: "high" });
    return { upstream: h.fake.requests[0]!.body, row: h.ledger.listRequests(h.experimentId)[0]! };
  }

  it("Route mit Stufe none: sendet reasoning.effort none statt die Felder nur wegzulassen", async () => {
    const { upstream, row } = await off(["max", "high", "low", "none"]);
    expect(upstream.reasoning).toEqual({ effort: "none" });
    expect(row.dropped_params).toContain("reasoning.effort=none (thinking off)");
  });

  it("Route ohne Stufe none: wie bisher keine Reasoning-Felder", async () => {
    const { upstream } = await off(null);
    expect(upstream).not.toHaveProperty("reasoning");
  });

  const entry = (reasoning: OpenRouterModelEntry["reasoning"]): OpenRouterModelEntry => ({ id: "x/y", ...(reasoning ? { reasoning } : {}) });

  it("Startregel: ohne Stufenangabe und mit Reasoning als Voreinstellung keine Abschaltung belegt (z. B. hy4-flash)", () => {
    expect(thinkingOffBlocker(entry({ mandatory: false, default_enabled: true }), "off")).toMatch(/Abschaltung nicht dokumentiert/);
    expect(thinkingOffBlocker(entry({ mandatory: false }), "off")).toMatch(/Abschaltung nicht dokumentiert/);
  });

  it("Startregel: Stufe none oder Reasoning nicht voreingestellt oder ohne Reasoning bleibt zulässig", () => {
    expect(thinkingOffBlocker(entry({ mandatory: false, default_enabled: true, supported_efforts: ["high", "low", "none"] }), "off")).toBeNull();
    expect(thinkingOffBlocker(entry({ mandatory: false, default_enabled: false }), "off")).toBeNull();
    expect(thinkingOffBlocker(entry(undefined), "off")).toBeNull();
    expect(thinkingOffBlocker(entry({ mandatory: false, default_enabled: true }), "standard")).toBeNull();
  });
});

describe("R3 Verlaufszählung für Abnahmetest 37", () => {
  it("zählt Assistant-Nachrichten und davon solche mit reasoning_details", () => {
    expect(reasoningHistory({ messages: [{ role: "user", content: "a" }] })).toEqual({ assistant: 0, with_reasoning_details: 0 });
    expect(
      reasoningHistory({
        messages: [
          { role: "user", content: "a" },
          { role: "assistant", content: null, tool_calls: [], reasoning_details: [{ type: "reasoning.encrypted", data: "x" }] },
          { role: "tool", content: "1" },
          { role: "assistant", content: "b", reasoning_details: [] },
          { role: "assistant", content: "c" },
        ],
      }),
    ).toEqual({ assistant: 3, with_reasoning_details: 1 });
  });

  it("Kostenbuch hält Verlauf und Antwortmerkmal je Request fest, ohne Inhalt", async () => {
    h = await createHarness();
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream", id: "g-37a", usage, reasoningDetails: [{ type: "reasoning.text", text: "geheim" }] });
    h.fake.enqueue({ kind: "json", id: "g-37b", usage });
    await (await h.chat(token, { ...MSG, max_tokens: 20, stream: true })).text();
    const history = [...MSG.messages, { role: "assistant", content: "Hallo", reasoning_details: [{ type: "reasoning.text", text: "geheim" }] }, { role: "user", content: "weiter" }];
    await h.chat(token, { ...MSG, messages: history, max_tokens: 20 });
    const [a, b] = h.ledger.listRequests(h.experimentId);
    expect(a).toMatchObject({ history_assistant: 0, history_reasoning_details: 0, response_reasoning_details: 1 });
    expect(b).toMatchObject({ history_assistant: 1, history_reasoning_details: 1, response_reasoning_details: 0 });
    expect(JSON.stringify([a, b])).not.toContain("geheim");
  });
});

// Befund Pilot 1 (2026-12-01): Konto-Guardrail sperrte den einzigen Endpunkt der festen Route, OpenRouter antwortete 404
describe("Routing-404, Fehlertext, Preisstaffeln", () => {
  const NO_ENDPOINTS = { error: { code: 404, message: "No endpoints found for x/y. Every candidate endpoint was removed during routing: Filter by Guardrails removed deepseek (Paid model training violation (account settings))" } };

  it("404 ohne Endpunkt stoppt das Experiment als Provider-Ablehnung mit Hinweis auf die Route, Kosten 0", async () => {
    h = await createHarness();
    const token = h.addTrial({ providerOrder: ["deepseek"] });
    h.fake.enqueue({ kind: "error", status: 404, body: NO_ENDPOINTS });
    await h.chat(token, { ...MSG, max_tokens: 20 });
    const row = h.ledger.listRequests(h.experimentId)[0]!;
    expect(row).toMatchObject({ status: "settled", cost_nano: 0, cost_source: "rejected" });
    expect(row.error).toContain("HTTP 404: No endpoints found");
    const exp = h.ledger.getExperiment(h.experimentId)!;
    expect(exp.halted_kind).toBe("provider");
    expect(exp.halted_reason).toMatch(/^Kein Endpunkt auf der Route .*provider_order und Kontoeinstellungen/);
  });

  it("anderer Fehler: kein Stopp, Fehlertext statt nur Status im Kostenbuch", async () => {
    h = await createHarness();
    const token = h.addTrial();
    h.fake.enqueue({ kind: "error", status: 404, body: { error: { message: "Model not found" } } });
    await h.chat(token, { ...MSG, max_tokens: 20 });
    const row = h.ledger.listRequests(h.experimentId)[0]!;
    expect(row.error).toBe("HTTP 404: Model not found");
    expect(h.ledger.getExperiment(h.experimentId)!.halted_kind).toBeNull();
  });

  it("Preis: je Feld der Höchstwert aus Grundpreis und Staffeln", () => {
    const price = routePriceFromEntry(
      {
        id: "x/y",
        pricing: {
          prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000003",
          overrides: [{ utc_days: ["monday"], utc_start: 100, utc_end: 400, prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000006" }, { min_prompt_tokens: 200000, prompt: "0.0000002" }],
        },
      },
      "t",
      "2026-12-01T00:00:00Z",
    );
    expect(price).toMatchObject({ input: 0.0000003, output: 0.0000012, cache_read: 0.000000006 });
    expect(routePriceFromEntry({ id: "x/y", pricing: { prompt: "0.000001", completion: "0.000002" } }, "t", "2026-12-01T00:00:00Z")).toMatchObject({ input: 0.000001, output: 0.000002 });
  });

  // Befund Screen 2026-12-01: Sol-Staffel ab 272k Prompt-Tokens ließ die Judge-Startregel 2,76 statt 1,88 EUR rechnen
  it("Preis: Staffel nach Promptgröße zählt nur, wenn ein Request sie erreichen kann; Zeitstaffel immer", () => {
    const pricing = {
      prompt: "0.000002", completion: "0.00001", input_cache_write: "0.0000025",
      overrides: [{ min_prompt_tokens: 272000, prompt: "0.000004", completion: "0.000015", input_cache_write: "0.000005" }],
    };
    expect(routePriceFromEntry({ id: "x/y", pricing }, "t", "2026-12-01T00:00:00Z", 20000)).toMatchObject({ input: 0.000002, output: 0.00001, cache_write: 0.0000025 });
    expect(routePriceFromEntry({ id: "x/y", pricing }, "t", "2026-12-01T00:00:00Z", 272000)).toMatchObject({ input: 0.000004, output: 0.000015 });
    expect(routePriceFromEntry({ id: "x/y", pricing }, "t", "2026-12-01T00:00:00Z")).toMatchObject({ input: 0.000004 });
    const timed = { prompt: "0.00000015", completion: "0.0000006", overrides: [{ utc_days: ["monday"], prompt: "0.0000003", completion: "0.0000012" }] };
    expect(routePriceFromEntry({ id: "x/y", pricing: timed }, "t", "2026-12-01T00:00:00Z", 1000)).toMatchObject({ input: 0.0000003, output: 0.0000012 });
    const endpoints = [{ tag: "openai", pricing }, { tag: "openai/fast", pricing: { prompt: "0.000004", completion: "0.00002" } }];
    expect(routePriceForProviders("x/y", endpoints, ["openai"], "t", "2026-12-01T00:00:00Z", 20000)).toMatchObject({ input: 0.000002, output: 0.00001 });
  });
});
