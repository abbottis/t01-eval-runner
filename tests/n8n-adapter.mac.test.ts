// n8n-Adapter (B.2, A1-Vertrag) mit echtem n8n-Container und simuliertem Provider. Braucht Docker (npm run test:mac).
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { N8nAdapter } from "../src/n8n/adapter.ts";
import { docker } from "../src/sandbox/docker.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";
import { n8nContext } from "./fakes/n8n-helpers.ts";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) if (e.isFile()) out.push(join(e.parentPath, e.name));
  return out;
}

async function noTrialContainers(): Promise<boolean> {
  const r = await docker(["ps", "-aq", "--filter", "label=t01.sandbox=1"]);
  return r.stdout.toString().trim() === "";
}

describe("n8n-Adapter", () => {
  it("Durchstich: Webhook-Start, zwei Stufen über den Proxy, Ergebnis im Arbeitsordner, Container weg", async () => {
    const { ctx, workDir } = await n8nContext(h, { trialId: "t-n8n", workflow: "durchstich.workflow.json" });
    h.fake.enqueue(
      { kind: "json", id: "gen-s1", usage: usage(20, 5), content: "Antwort eins" },
      { kind: "json", id: "gen-s2", usage: usage(30, 6), content: "Antwort zwei" },
    );
    const outcome = await new N8nAdapter().run(ctx);

    expect(outcome).toEqual({ kind: "completed" });
    expect(await readFile(join(workDir, "ergebnis.txt"), "utf8")).toBe("Antwort zwei");
    // Beide Stufen gingen über den Proxy: echter Schlüssel nur dort, Modell vom Trial, Stufe aus dem Header
    expect(h.fake.completionCount).toBe(2);
    for (const r of h.fake.requests) {
      expect(r.headers.authorization).toBe("Bearer sk-test-not-real");
      expect(r.body.model).toBe("author/model-a");
      expect(r.body.max_tokens).toBe(2000);
    }
    expect(h.fake.requests[0]!.body.messages[0].content).toBe("Stufe 1 für t-n8n");
    expect(h.ledger.listRequests(h.experimentId).map((r) => [r.trial_id, r.stage_id, r.status])).toEqual([
      ["t-n8n", "stufe-1", "settled"],
      ["t-n8n", "stufe-2", "settled"],
    ]);
    // Ersetzte Workflow-Kopie und Laufprotokoll liegen im Trial-Ordner, das Token in keiner Datei
    const trialRoot = dirname(workDir);
    const files = await filesUnder(trialRoot);
    expect(files.some((f) => f.endsWith("n8n/workflow.json"))).toBe(true);
    for (const f of files) expect(await readFile(f, "utf8"), f).not.toContain(ctx.token);
    const run = JSON.parse(await readFile(join(trialRoot, "n8n", "run.json"), "utf8"));
    expect(run.webhook_status).toBe(200);
    expect(run.elapsed_ms).toBeGreaterThan(0);
    expect(await noTrialContainers()).toBe(true);
  });

  it("Proxy-Stopp (403) wird zu limit_stopped mit dem Code", async () => {
    const { ctx } = await n8nContext(h, { trialId: "t-n8n-limit", workflow: "durchstich.workflow.json", maxRequests: 1 });
    h.fake.enqueue({ kind: "json", id: "gen-s1", usage: usage(20, 5), content: "eins" });
    const outcome = await new N8nAdapter().run(ctx);
    expect(outcome).toEqual({ kind: "limit_stopped", reason: "request_limit" });
    expect(h.fake.completionCount).toBe(1);
    expect(await noTrialContainers()).toBe(true);
  });

  it("Trial-Deadline beendet den Container, Ergebnis limit_stopped", async () => {
    const { ctx, abort } = await n8nContext(h, { trialId: "t-n8n-wait", workflow: "warten.workflow.json" });
    const running = new N8nAdapter().run(ctx);
    // Erst abbrechen, wenn der Webhook läuft (n8n-Start dauert einige Sekunden)
    setTimeout(() => abort.abort(new Error("Trial-Deadline erreicht")), 25_000);
    const outcome = await running;
    // Wait-Node 60 s (unter rund 65 s wartet n8n im Prozess; längere Wartezeiten parkt n8n und antwortet sofort)
    expect(outcome.kind).toBe("limit_stopped");
    expect(h.fake.completionCount).toBe(0);
    expect(await noTrialContainers()).toBe(true);
  }, 120_000);

  it("Fehler beim Vorbereiten des Workflows wird zu infra_error, ohne Container", async () => {
    const { ctx } = await n8nContext(h, { trialId: "t-n8n-infra", workflow: "quellen/q1.md" });
    const outcome = await new N8nAdapter().run(ctx);
    expect(outcome.kind).toBe("infra_error");
    expect(h.fake.completionCount).toBe(0);
  });
});
