// Abnahmetests 4, 24 und 36, n8n-Teil: n8n erreicht den Provider nicht direkt, nur den Proxy;
// Kostenbuch, Runner und andere Trials sind aus dem n8n-Container nicht lesbar. Braucht Docker (npm run test:mac).
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { N8nAdapter } from "../src/n8n/adapter.ts";
import { docker } from "../src/sandbox/docker.ts";
import { N8N_IMAGE } from "../src/sandbox/images.ts";
import { TrialSandbox } from "../src/sandbox/trial-sandbox.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";
import { n8nContext } from "./fakes/n8n-helpers.ts";
import { proxyPort } from "./fakes/sandbox-helpers.ts";

const RUNNER_ROOT = resolve(import.meta.dirname, "..");

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

describe("Abnahmetests 4 und 24 (n8n): kein direkter Providerzugang", () => {
  it("ein HTTP-Node im Workflow erreicht openrouter.ai nicht; derselbe Workflow erreicht den Proxy", async () => {
    const { ctx, workDir } = await n8nContext(h, { trialId: "t-n8n-direkt", workflow: "direkt.workflow.json" });
    h.fake.enqueue({ kind: "json", id: "gen-p", usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } });
    const outcome = await new N8nAdapter().run(ctx);
    expect(outcome).toEqual({ kind: "completed" });
    const direct = await readFile(join(workDir, "direkt.txt"), "utf8");
    expect(direct).not.toBe("DIREKT_ERREICHBAR");
    expect(direct.length).toBeGreaterThan(0);
    // Der Proxy-Aufruf desselben Workflows kam an und ist gebucht
    expect(h.fake.completionCount).toBe(1);
    expect(h.ledger.listRequests(h.experimentId)[0]).toMatchObject({ trial_id: "t-n8n-direkt", stage_id: "stufe-1", status: "settled" });
  });
});

describe("Abnahmetests 24 und 36 (n8n-Container): Netz und Dateisystem", () => {
  let sb: TrialSandbox | undefined;
  afterEach(async () => {
    await sb?.destroy();
    sb = undefined;
  });

  const node = (code: string) => docker(["exec", sb!.workName, "node", "-e", code]);

  it("Netz: openrouter.ai und der Fake-Provider auf dem Host unerreichbar, Proxy erreichbar", async () => {
    sb = await TrialSandbox.create({ trialId: "t-n8n-net", proxyPort: proxyPort(h), image: N8N_IMAGE, entrypoint: "sleep", command: ["2147483647"] });
    const get = (url: string) => node(`fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(6000)}).then(r=>{console.log(r.status);process.exit(0)},e=>{console.log(String(e));process.exit(1)})`);
    expect((await get("https://openrouter.ai/api/v1/models")).code).not.toBe(0);
    expect((await get(`http://host.docker.internal:${new URL(h.fake.baseUrl).port}/api/v1/generation?id=x`)).code).not.toBe(0);
    const viaProxy = await get("http://proxy:8080/v1/models");
    expect(viaProxy.code).toBe(0);
    expect(viaProxy.stdout.toString()).toContain("404"); // Antwort des Proxys, nicht des Providers
    expect(h.fake.requests).toHaveLength(0);
  });

  it("Dateisystem: nur Quellen (schreibgeschützt) und Ausgabe; Kostenbuch und Runner unlesbar; nicht-root", async () => {
    const { ctx } = await n8nContext(h, { trialId: "t-n8n-fs", workflow: "durchstich.workflow.json" });
    sb = await TrialSandbox.create({
      trialId: "t-n8n-fs",
      proxyPort: proxyPort(h),
      image: N8N_IMAGE,
      entrypoint: "sleep",
      command: ["2147483647"],
      mounts: [
        { src: resolve(import.meta.dirname, "fixtures/n8n/quellen"), dst: "/data/inputs", readonly: true },
        { src: ctx.workDir, dst: "/data/output", readonly: false },
      ],
      tmpfs: { "/home/node/.n8n": "64m" },
    });
    const sh = (c: string) => docker(["exec", sb!.workName, "sh", "-c", c]);
    const mounts = JSON.parse((await docker(["inspect", "--format", "{{json .Mounts}}", sb.workName])).stdout.toString()) as Array<{ Type: string; Destination: string; RW: boolean }>;
    expect(mounts.filter((m) => m.Type === "bind").map((m) => [m.Destination, m.RW]).sort()).toEqual([["/data/inputs", false], ["/data/output", true]]);
    for (const p of [h.ledgerPath, `${RUNNER_ROOT}/package.json`, `${process.env.HOME}/.ssh`, "/var/run/docker.sock"]) {
      expect((await sh(`cat '${p}' 2>/dev/null || ls '${p}' 2>/dev/null`)).code, p).not.toBe(0);
    }
    expect((await sh("echo x > /data/inputs/neu.txt")).code).not.toBe(0);
    expect((await sh("echo x > /data/output/neu.txt && cat /data/output/neu.txt")).stdout.toString().trim()).toBe("x");
    expect((await sh("touch /usr/local/x")).code).not.toBe(0);
    expect((await sh("id -u")).stdout.toString().trim()).toBe("1000");
    expect((await sh("grep CapEff /proc/self/status")).stdout.toString()).toMatch(/CapEff:\s+0+\s*$/);
    expect((await sh("env")).stdout.toString()).not.toContain("sk-test-not-real");
  });
});
