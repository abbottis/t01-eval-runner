import type { ReasoningRoute } from "../../src/provider/openrouter-models.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoutePrice } from "../../contracts/index.ts";
import type { EstimateGate } from "../../src/accounting/incremental-estimate.ts";
import { Ledger, type Role, type TrialInit } from "../../src/accounting/ledger.ts";
import type { ThinkingPolicy } from "../../src/proxy/params.ts";
import { ModelProxy } from "../../src/proxy/server.ts";
import { FakeOpenRouter } from "./fake-openrouter.ts";

/** Testaufbau: Kostenbuch in temporärer Datei, simulierter Provider, Proxy davor. */

export const TEST_PRICE = RoutePrice.parse({
  currency: "USD",
  unit: "per_million_tokens",
  input: 3,
  output: 15,
  source: "test-fixture",
  retrieved_at: "2026-10-19T08:00:00Z",
});

export const EUR_PER_USD = 0.9;

export interface Harness {
  dir: string;
  ledgerPath: string;
  ledger: Ledger;
  fake: FakeOpenRouter;
  proxy: ModelProxy;
  proxyUrl: string;
  experimentId: string;
  addTrial(over?: Partial<TrialInit> & { role?: Role; reasoningShare?: number; reasoningRoute?: ReasoningRoute; tokenizerFactor?: number; providerOrder?: string[] }): string;
  chat(token: string, body: Record<string, unknown>, headers?: Record<string, string>): Promise<Response>;
  cleanup(): Promise<void>;
}

let trialSeq = 0;

export async function createHarness(opts: { budgetEur?: Partial<{ candidate: number; judge: number; setup: number; max_total: number }>; now?: () => number; tokenizerFactor?: number; tokenizerOffset?: number; thinking?: ThinkingPolicy; estimateGate?: EstimateGate; outputReserveTokens?: number } = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "t01-"));
  const ledgerPath = join(dir, "ledger.sqlite");
  const ledger = new Ledger(ledgerPath);
  const experimentId = "exp-test";
  ledger.ensureExperiment({
    experiment_id: experimentId,
    budget_eur: { candidate: 6.5, judge: 1.5, setup: 0.25, max_total: 9, ...opts.budgetEur },
    eur_per_usd: EUR_PER_USD,
    fx_source: "test-fixture",
  });
  const fake = new FakeOpenRouter();
  const baseUrl = await fake.start();
  const proxy = new ModelProxy({
    ledger,
    upstream: { baseUrl, apiKey: "sk-test-not-real" },
    price: TEST_PRICE,
    tokenizerFactor: opts.tokenizerFactor ?? 1.5,
    ...(opts.tokenizerOffset !== undefined ? { tokenizerOffset: opts.tokenizerOffset } : {}),
    ...(opts.estimateGate ? { estimateGate: opts.estimateGate } : {}),
    ...(opts.outputReserveTokens !== undefined ? { outputReserveTokens: opts.outputReserveTokens } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.thinking ? { thinking: opts.thinking } : {}),
  });
  const proxyUrl = await proxy.listen();
  const now = opts.now ?? Date.now;

  return {
    dir,
    ledgerPath,
    ledger,
    fake,
    proxy,
    proxyUrl,
    experimentId,
    addTrial({ reasoningShare, reasoningRoute, tokenizerFactor, providerOrder, ...over } = {}) {
      const trial_id = over.trial_id ?? `trial-${++trialSeq}`;
      ledger.registerTrial({
        trial_id,
        experiment_id: experimentId,
        run_id: "run-test",
        task_id: "A2",
        role: "candidate",
        model: "author/model-a",
        max_requests: 6,
        max_input_tokens: 40_000,
        max_output_tokens: 16_000,
        deadline_ms: now() + 5 * 60_000,
        ...over,
      });
      return proxy.issueCredential(trial_id, { ...(reasoningShare !== undefined ? { reasoningShare } : {}), ...(reasoningRoute ? { reasoningRoute } : {}), ...(tokenizerFactor !== undefined ? { tokenizerFactor } : {}), ...(providerOrder ? { providerOrder } : {}) });
    },
    chat(token, body, headers = {}) {
      return fetch(`${proxyUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
        body: JSON.stringify(body),
      });
    },
    async cleanup() {
      await proxy.close();
      await fake.stop();
      ledger.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export const MSG = { messages: [{ role: "user", content: "Rechne 2 + 2." }] };
