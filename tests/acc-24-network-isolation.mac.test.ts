// Abnahmetest 24: Ein direkter Provideraufruf aus der Arbeitsumgebung schlägt fehl;
// erreichbar ist nur der Proxy über die Weiterleitung. Braucht Docker (npm run test:mac).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TrialSandbox } from "../src/sandbox/trial-sandbox.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";
import { sh, startSandbox } from "./fakes/sandbox-helpers.ts";

let h: Harness;
let sb: TrialSandbox;
let token: string;
beforeEach(async () => {
  h = await createHarness();
  token = h.addTrial({ trial_id: "t-net" });
  ({ sandbox: sb } = await startSandbox(h, "t-net", { "eingabe.txt": "Hallo\n" }));
});
afterEach(async () => {
  await sb?.destroy();
  await h.cleanup();
});

const chatBody = JSON.stringify({ messages: [{ role: "user", content: "Hallo" }], max_tokens: 50 });

describe("Abnahmetest 24: Netzisolation der Arbeitsumgebung", () => {
  it("erreicht openrouter.ai nicht (weder per Name noch per IP)", async () => {
    const byName = await sh(sb, "wget -q -T 5 -O- https://openrouter.ai/api/v1/models");
    expect(byName.code).not.toBe(0);
    const byIp = await sh(sb, "wget -q -T 5 -O- http://1.1.1.1/");
    expect(byIp.code).not.toBe(0);
  });

  it("erreicht den simulierten Provider auf dem Host nicht direkt, nur den Proxy", async () => {
    const fakePort = new URL(h.fake.baseUrl).port;
    const direct = await sh(sb, `wget -q -T 5 -O- http://host.docker.internal:${fakePort}/api/v1/generation?id=x`);
    expect(direct.code).not.toBe(0);
    expect(h.fake.requests).toHaveLength(0);
  });

  it("leitet über die Weiterleitung zum Proxy; der Proxy bucht und setzt den echten Schlüssel", async () => {
    h.fake.enqueue({ kind: "json", id: "gen-sb", usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }, content: "aus dem Container" });
    const r = await sh(
      sb,
      `wget -q -T 10 -O- --header 'Content-Type: application/json' --header 'Authorization: Bearer ${token}' --post-data '${chatBody}' "$T01_PROXY_URL/chat/completions"`,
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain("aus dem Container");
    expect(h.fake.completionCount).toBe(1);
    expect(h.fake.requests[0]!.headers.authorization).toBe("Bearer sk-test-not-real");
    expect(h.ledger.listRequests(h.experimentId)[0]).toMatchObject({ trial_id: "t-net", status: "settled", generation_id: "gen-sb" });
  });

  it("die Weiterleitung führt nur zum Proxy: andere Pfade beantwortet der Proxy, ohne den Provider", async () => {
    const r = await sh(sb, `wget -q -T 5 -O- --header 'Authorization: Bearer ${token}' http://proxy:8080/v1/models; echo; wget -T 5 -O- http://proxy:8080/v1/models 2>&1 || true`);
    expect(r.out).toContain("404");
    expect(h.fake.requests).toHaveLength(0);
  });

  it("ohne gültiges Trial-Token lehnt der Proxy ab, bevor der Provider erreicht wird", async () => {
    const r = await sh(
      sb,
      `wget -T 5 -O- --header 'Content-Type: application/json' --header 'Authorization: Bearer sk-or-v1-geraten' --post-data '${chatBody}' http://proxy:8080/v1/chat/completions 2>&1`,
    );
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("401");
    expect(h.fake.completionCount).toBe(0);
  });
});
