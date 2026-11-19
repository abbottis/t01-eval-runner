// C.4/R3b auf dem Mac: A7-Ausführungsphase mit echter Bewertungsinstanz (n8n 2.44.5) und dem Platzhalter-
// Fixtureserver aus tests/fixtures/n8n-build. Abnahmetest 24 (Bewertungsinstanz erreicht weder openrouter.ai noch
// Host oder Proxy), 36 (Steuerport des Fixtureservers aus n8n unerreichbar, Token nicht in Artefakten), 12 (Runner-Teil)
// und 28 (Bewertungsinstanz getrennt von den Validierungsinstanzen). Braucht Docker (npm run test:mac). Keine Kosten.
import { cp, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type N8nBuild, N8nExecutionRun } from "../contracts/index.ts";
import type { TrialDiagnostics } from "../src/controller/screen.ts";
import { DockerN8nExecution, EXECUTION_DIR } from "../src/n8n/execution.ts";
import { PiN8nAdapter, VALIDATE_TOOL } from "../src/n8n/pi-n8n-adapter.ts";
import { docker } from "../src/sandbox/docker.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";
import { proxyPort } from "./fakes/sandbox-helpers.ts";
import { trialContext, ZERO_SHA } from "./fakes/trial-context.ts";

const FIX = resolve(import.meta.dirname, "fixtures/n8n-build");
const BUILD: N8nBuild = {
  artifact: "workflow.json",
  allowlist: { path: "allowed-nodes.json", sha256: ZERO_SHA },
  validator_max_calls: 5,
  build_minutes: 6,
  run_minutes: 4,
  placeholders: { base_url: "__T01_SERVICES_BASE_URL__", credential: "t01-services" },
  fixture_server: { entrypoint: "fixture-server.mjs", cases: { path: "cases.json", sha256: ZERO_SHA } },
};
const task = () => ({ task_id: "A7", runtime: "pi_n8n" as const, area: "technical" as const, briefing: { path: "briefing.md", sha256: ZERO_SHA }, inputs: [], n8n_build: BUILD, limits: { max_minutes: 10, max_requests: 20, max_input_tokens: 120_000, max_output_tokens: 30_000 } });
const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
const call = (id: string, name: string, args: object) => ({ id, name, arguments: JSON.stringify(args) });
const noLeftovers = async () =>
  (await docker(["ps", "-aq", "--filter", "label=t01.sandbox=1"])).stdout.toString().trim() === "" &&
  (await docker(["network", "ls", "-q", "--filter", "label=t01.sandbox=1"])).stdout.toString().trim() === "";
const fetchIn = (container: string, url: string) =>
  docker(["exec", container, "node", "-e", `fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(6000)}).then(r=>{console.log(r.status);process.exit(0)},e=>{console.log(String(e.cause?.code??e));process.exit(1)})`]);

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

describe("R3b: Bewertungsinstanz mit Fixtureserver", () => {
  it("führt beide Fälle in Reihenfolge aus; Netzgrenzen (Abnahmetests 24, 36); Store bleibt über Fälle; Token nicht in Artefakten", async () => {
    const { ctx, workDir } = await trialContext(h, { trialId: "t-a7-exec", suiteDir: FIX, task: task() });
    await cp(join(FIX, "workflow-ok.json"), join(workDir, "workflow.json"));
    const diag: TrialDiagnostics = {};
    ctx.reportDiagnostics = (d) => Object.assign(diag, d);
    const net: Record<string, string> = {};
    const probe = async ({ n8n, services }: { n8n: string; services: string }) => {
      const r = async (label: string, container: string, url: string) => {
        const x = await fetchIn(container, url);
        net[label] = `${x.code}:${x.stdout.toString().trim()}`;
      };
      await r("n8n→openrouter", n8n, "https://openrouter.ai/api/v1/models");
      await r("n8n→host-provider", n8n, `http://host.docker.internal:${new URL(h.fake.baseUrl).port}/`);
      await r("n8n→host-proxy", n8n, `http://host.docker.internal:${proxyPort(h)}/v1/models`);
      await r("n8n→services-ohne-token", n8n, "http://services:8080/search");
      await r("n8n→steuerport", n8n, "http://services:8081/__health");
      await r("services→openrouter", services, "https://openrouter.ai/api/v1/models");
    };
    const t0 = performance.now();
    const outcome = await new DockerN8nExecution({ probe }).run(ctx, { build: BUILD, deadlineMs: Date.now() + 4 * 60_000 });
    console.log(`R3b-Messung: Ausführungsphase mit 2 Fällen ${Math.round(performance.now() - t0)} ms; Netz ${JSON.stringify(net)}`);
    expect(outcome).toEqual({ kind: "completed" });

    expect(net["n8n→openrouter"]).toMatch(/^1:/);
    expect(net["n8n→host-provider"]).toMatch(/^1:/);
    expect(net["n8n→host-proxy"]).toMatch(/^1:/);
    expect(net["n8n→services-ohne-token"]).toBe("0:401");
    expect(net["n8n→steuerport"]).toMatch(/^1:/);
    expect(net["services→openrouter"]).toMatch(/^1:/);
    expect(h.fake.requests).toHaveLength(0);

    const dir = join(workDir, EXECUTION_DIR);
    const run = N8nExecutionRun.parse(JSON.parse(await readFile(join(dir, "run.json"), "utf8")));
    expect(run).toMatchObject({ import: { status: "ok" }, publish: { status: "ok" }, start: { status: "ok" }, webhook: { path: "t01-probe", registered: true }, infra_error: null });
    expect(run.cases.map((c) => [c.case_id, c.status, c.http_status])).toEqual([["fall-1", "done", 200], ["fall-2", "done", 200]]);
    expect(run.cases[0]!.content_type).toContain("application/json");
    // Antwort des letzten Nodes = Antwort des Fixtureservers; Store wächst über die Fälle
    expect(JSON.parse(run.cases[0]!.response!)).toEqual({ case_id: "fall-1", calls: 1 });
    expect(JSON.parse(run.cases[1]!.response!)).toEqual({ case_id: "fall-2", calls: 2 });
    expect(JSON.parse(await readFile(join(dir, "store", "calls.json"), "utf8"))).toEqual(["fall-1", "fall-2"]);
    const log = (await readFile(join(dir, "fixture-log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(log.filter((e) => e.reset).map((e) => e.reset)).toEqual(["fall-1", "fall-2"]);
    expect(log.filter((e) => e.path === "/search" && e.auth_ok).map((e) => e.case_id)).toEqual(["fall-1", "fall-2"]);
    // Token: genau 48 Hex-Zeichen; sha256-Werte (64) in run.json zählen nicht
    for (const f of ["run.json", "fixture-log.jsonl"]) expect(await readFile(join(dir, f), "utf8")).not.toMatch(/(?<![0-9a-f])[0-9a-f]{48}(?![0-9a-f])/);
    expect(diag.execution).toMatchObject({ cases: 2, done: 2, import: "ok", webhook_registered: true });
    expect(await noLeftovers()).toBe(true);
  }, 400_000);

  it("Abnahmetest 12 (Runner-Teil): kaputter Workflow endet completed, Import failed, alle Fälle not_run", async () => {
    const { ctx, workDir } = await trialContext(h, { trialId: "t-a7-kaputt", suiteDir: FIX, task: task() });
    await cp(join(FIX, "workflow-kaputt.json"), join(workDir, "workflow.json"));
    const outcome = await new DockerN8nExecution().run(ctx, { build: BUILD, deadlineMs: Date.now() + 4 * 60_000 });
    expect(outcome).toEqual({ kind: "completed" });
    const run = N8nExecutionRun.parse(JSON.parse(await readFile(join(workDir, EXECUTION_DIR, "run.json"), "utf8")));
    console.log(`R3b-Kaputt: import ${JSON.stringify(run.import)}, webhook ${JSON.stringify(run.webhook)}`);
    expect(run.artifact).toMatchObject({ present: true, problem: null });
    expect(run.import.status).toBe("failed");
    expect(run.webhook.registered).toBe(false);
    expect(run.cases.every((c) => c.status === "not_run")).toBe(true);
    expect(await noLeftovers()).toBe(true);
  }, 400_000);
});

describe("R3b: A7 durchgehend (Bauphase mit Pi, dann Ausführung)", () => {
  it("Abnahmetest 28: Bewertungsinstanz getrennt von der Validierungsinstanz; Ergebnis unter _execution", async () => {
    const { ctx, workDir } = await trialContext(h, { trialId: "t-a7-ganz", suiteDir: FIX, task: task(), maxRequests: 20 });
    const wf = await readFile(join(FIX, "workflow-ok.json"), "utf8");
    h.fake.enqueue(
      { kind: "stream", id: "g1", usage: usage(500, 50), toolCalls: [call("w", "write", { path: "workflow.json", content: wf })] },
      { kind: "stream", id: "g2", usage: usage(600, 20), toolCalls: [call("v1", VALIDATE_TOOL, { path: "workflow.json" })] },
      // Kandidat legt ein eigenes _execution/ an; der Runner entfernt es vor der Ausführung
      { kind: "stream", id: "g3", usage: usage(700, 20), toolCalls: [call("f", "bash", { command: "mkdir -p _execution && echo '{\"gefälscht\":true}' > _execution/run.json" })] },
      { kind: "stream", id: "g4", usage: usage(800, 5), content: ["fertig"] },
    );
    let during: string[] = [];
    const execution = new DockerN8nExecution({
      probe: async () => {
        // Während der Ausführung laufen nur Fixtureserver und Bewertungsinstanz dieses Trials
        during = (await docker(["ps", "--filter", "label=t01.trial=t-a7-ganz", "--format", "{{.Label \"t01.role\"}}"])).stdout.toString().trim().split("\n").sort();
      },
    });
    const outcome = await new PiN8nAdapter({ execution }).run(ctx);
    expect(outcome).toEqual({ kind: "completed" });
    expect(during).toEqual(["n8n-eval", "n8n-services"]);
    const vlog = (await readFile(join(dirname(workDir), "n8n", "validator.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(vlog.map((e) => e.status)).toEqual(["ok"]);
    const run = N8nExecutionRun.parse(JSON.parse(await readFile(join(workDir, EXECUTION_DIR, "run.json"), "utf8")));
    expect(run.preexisting_execution_removed).toBe(true);
    expect(run.cases.map((c) => c.status)).toEqual(["done", "done"]);
    expect(h.ledger.listRequests(h.experimentId)).toHaveLength(4);
    expect(await noLeftovers()).toBe(true);
  }, 600_000);
});
