// SPEC, Punkt 10: Stichprobenabgleich abgerechneter Requests gegen /generation nach dem Lauf.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkGenerations, pickSample } from "../src/accounting/generation-check.ts";
import type { RequestRow } from "../src/accounting/ledger.ts";
import { createHarness, type Harness, MSG } from "./fakes/harness.ts";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });

async function call(token: string): Promise<void> {
  await (await h.chat(token, MSG)).text();
}

describe("Stichprobe", () => {
  const row = (i: number, status = "settled", gen: string | null = `g${i}`) => ({ request_id: `r${i}`, status, generation_id: gen }) as unknown as RequestRow;
  it("nimmt ersten, mittleren und letzten abgerechneten Request mit Generation-ID", () => {
    const rows = [row(1), row(2, "pending"), row(3), row(4, "settled", null), row(5), row(6), row(7)];
    expect(pickSample(rows).map((s) => [s.row.request_id, s.position])).toEqual([["r1", 1], ["r5", 5], ["r7", 7]]);
    expect(pickSample([row(1), row(2)]).map((s) => s.row.request_id)).toEqual(["r1", "r2"]);
  });
});

describe("Abgleich gegen /generation", () => {
  it("wiederholt bei 404, vergleicht Token und Kosten und ändert das Kostenbuch nicht", async () => {
    const token = h.addTrial({ trial_id: "t-check" });
    h.fake.enqueue({ kind: "json", id: "gen-a", usage: usage(40, 5) }, { kind: "json", id: "gen-b", usage: usage(60, 7) });
    await call(token);
    await call(token);
    const before = JSON.stringify(h.ledger.listRequests(h.experimentId));

    // gen-a erst nach dem ersten Warten verfügbar (Verhalten aus A.4); gen-b sofort, aber mit abweichenden Token
    h.fake.generations.set("gen-b", { native_tokens_prompt: 61, native_tokens_completion: 7, total_cost: 0.001 });
    const sleeps: number[] = [];
    const res = await checkGenerations(h.ledger, h.experimentId, { baseUrl: h.fake.baseUrl, apiKey: "sk-test" }, {
      sleep: async (ms) => {
        sleeps.push(ms);
        h.fake.generations.set("gen-a", { native_tokens_prompt: 40, native_tokens_completion: 5, total_cost: 0.0005 });
      },
    });

    expect(res).toMatchObject({ checked: 2, matched: 1, mismatched: 1, unavailable: 0, first_attempt_not_found: 1 });
    expect(res.rows[0]).toMatchObject({ generation_id: "gen-a", available_after_attempt: 2, tokens_match: true });
    expect(res.rows[0]!.attempts.map((a) => a.http_status)).toEqual([404, 200]);
    expect(res.rows[1]).toMatchObject({ generation_id: "gen-b", available_after_attempt: 1, tokens_match: false });
    expect(sleeps).toEqual([5_000]);
    expect(JSON.stringify(h.ledger.listRequests(h.experimentId))).toBe(before);
  });

  it("meldet nicht abrufbare Generationen nach allen Versuchen", async () => {
    const token = h.addTrial({ trial_id: "t-none" });
    h.fake.enqueue({ kind: "json", id: "gen-x", usage: usage(40, 5) });
    await call(token);
    const res = await checkGenerations(h.ledger, h.experimentId, { baseUrl: h.fake.baseUrl, apiKey: "sk-test" }, { sleep: async () => {} });
    expect(res).toMatchObject({ checked: 1, unavailable: 1, first_attempt_not_found: 1 });
    expect(res.rows[0]!.attempts).toHaveLength(4);
  });
});
