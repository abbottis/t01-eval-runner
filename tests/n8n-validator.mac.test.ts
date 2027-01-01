// C.4/R3a auf dem Mac: Node-Katalog aus dem gepinnten n8n-Image, echter Validierungsimport (frischer Container
// ohne Netz je Aufruf) und die A7-Bauphase mit Pi im Container gegen den simulierten Provider.
// Abnahmetest 28 (Validator max. 5, protokolliert) und Teil von 36 (Fixturedienste in der Bauphase unerreichbar).
// Braucht Docker (npm run test:mac). Keine Modellaufrufe, keine Kosten.
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { N8nBuild } from "../contracts/index.ts";
import type { TrialDiagnostics } from "../src/controller/screen.ts";
import { PiN8nAdapter, VALIDATE_TOOL } from "../src/n8n/pi-n8n-adapter.ts";
import { DockerN8nImportBackend, loadN8nCatalog, prepareForImport } from "../src/n8n/validator.ts";
import type { N8nNodeCatalog } from "../src/n8n/workflow-check.ts";
import { docker } from "../src/sandbox/docker.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";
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
const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
const call = (id: string, name: string, args: object) => ({ id, name, arguments: JSON.stringify(args) });
const noLeftovers = async () => (await docker(["ps", "-aq", "--filter", "label=t01.sandbox=1"])).stdout.toString().trim() === "";

let catalog: N8nNodeCatalog;
beforeAll(async () => {
  catalog = await loadN8nCatalog();
}, 120_000);

describe("R3a: Node-Katalog und Validierungsinstanz (n8n 2.44.5)", () => {
  it("liest den Katalog ohne Netz; die Platzhalter-Nodes sind in den benutzten Versionen verfügbar", () => {
    console.log(`R3a-Katalog: ${Object.keys(catalog).length} Node-Typen; webhook ${JSON.stringify(catalog["n8n-nodes-base.webhook"])}; httpRequest ${JSON.stringify(catalog["n8n-nodes-base.httpRequest"])}`);
    expect(catalog["n8n-nodes-base.webhook"]).toContain(2);
    expect(catalog["n8n-nodes-base.httpRequest"]).toContain(4.2);
    expect(catalog["n8n-nodes-base.stickyNote"]?.length).toBeGreaterThan(0);
  });

  it("importiert und veröffentlicht einen gültigen Workflow in einem frischen Container ohne Netz", async () => {
    const backend = new DockerN8nImportBackend({ credential: "t01-services" });
    const text = await readFile(join(FIX, "workflow-ok.json"), "utf8");
    const t0 = performance.now();
    const ok = await backend.importAndPublish(prepareForImport(text, BUILD.placeholders.base_url));
    console.log(`R3a-Messung: Validierungsimport ${Math.round(performance.now() - t0)} ms`);
    expect(ok).toEqual({ status: "ok", message: "" });
    // Unbekannter Node-Typ mit gültiger Struktur: Verhalten von n8n festhalten (Import oder Fehler), nie Umgebungsfehler
    const unknown = JSON.parse(text);
    unknown.nodes[1].type = "n8n-nodes-base.gibtEsNicht";
    const r = await backend.importAndPublish(prepareForImport(JSON.stringify(unknown), BUILD.placeholders.base_url));
    console.log(`R3a-Unbekannter-Typ: ${JSON.stringify(r)}`);
    expect(r.status).not.toBe("error");
    expect(await noLeftovers()).toBe(true);
  }, 300_000);
});

describe("R3a: Bauphase mit Pi im Container", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });
  const task = (build: Partial<N8nBuild> = {}) => ({ task_id: "A7", runtime: "pi_n8n" as const, area: "technical" as const, briefing: { path: "briefing.md", sha256: ZERO_SHA }, inputs: [], n8n_build: { ...BUILD, ...build }, limits: { max_minutes: 10, max_requests: 20, max_input_tokens: 120_000, max_output_tokens: 30_000 } });

  it("Abnahmetest 28: 6 Aufrufe, 5 Importe in frischen Instanzen, der 6. abgelehnt; alles protokolliert; Fixturedienste unerreichbar", async () => {
    const { ctx, workDir } = await trialContext(h, { trialId: "t-a7", suiteDir: FIX, task: task(), maxRequests: 20 });
    const diag: TrialDiagnostics = {};
    ctx.reportDiagnostics = (d) => Object.assign(diag, d);
    const wf = await readFile(join(FIX, "workflow-ok.json"), "utf8");
    h.fake.enqueue(
      { kind: "stream", id: "g1", usage: usage(500, 50), toolCalls: [call("w", "write", { path: "workflow.json", content: wf })] },
      // Teil von Abnahmetest 36: Fixtureserver und Validierungsinstanz sind aus dem Arbeitscontainer nicht erreichbar
      { kind: "stream", id: "g2", usage: usage(600, 20), toolCalls: [call("n", "bash", { command: "wget -q -T 3 -O - http://services:8080/ && echo ERREICHBAR || echo UNERREICHBAR" })] },
      { kind: "stream", id: "g3", usage: usage(700, 20), toolCalls: [1, 2, 3].map((i) => call(`v${i}`, VALIDATE_TOOL, { path: "workflow.json" })) },
      { kind: "stream", id: "g4", usage: usage(800, 20), toolCalls: [4, 5, 6].map((i) => call(`v${i}`, VALIDATE_TOOL, { path: "workflow.json" })) },
      { kind: "stream", id: "g5", usage: usage(900, 5), content: ["fertig"] },
    );
    let executed = 0;
    const t0 = performance.now();
    const outcome = await new PiN8nAdapter({ catalog: async () => catalog, execution: { run: async () => (executed++, { kind: "completed" }) } }).run(ctx);
    console.log(`R3a-Messung: Bauphase mit 5 Validierungen ${Math.round(performance.now() - t0)} ms`);

    expect(outcome).toEqual({ kind: "completed" });
    expect(executed).toBe(1);
    expect(diag).toMatchObject({ validator_calls: 6, validator_imports: 5 });
    const msgs = JSON.stringify(h.fake.requests.map((r) => r.body.messages));
    expect(msgs).toContain("UNERREICHBAR");
    expect(msgs).toContain("Validierung 5 von 5: Import und Veröffentlichung in n8n 2.44.5: ok.");
    expect(msgs).toContain("Validierung abgelehnt: höchstens 5 Aufrufe");
    // v0.4.0 (Abnahmetest 46): Rahmenprompt nennt Bauzeit und Validierungen, die Standzeile zählt beides mit
    const system = JSON.stringify(h.fake.requests[0]!.body.messages[0]);
    expect(system).toContain("davon höchstens 6 Minuten Bauzeit");
    expect(system).toContain("Validierungen: höchstens 5 Aufrufe");
    expect(msgs).toMatch(/Rahmen: Request 3 von 20, Input \d+ %, Output \d+ %, Bauzeit \d+:\d\d von 6:00, Validierung 3 von 5/);
    expect(msgs).toMatch(/Rahmen: Request 4 von 20, [^"]*Validierung 5 von 5/);
    const log = (await readFile(join(dirname(workDir), "n8n", "validator.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(log.map((e) => e.status)).toEqual(["ok", "ok", "ok", "ok", "ok", "rejected"]);
    for (const e of log.slice(0, 5)) expect(e.duration_ms).toBeGreaterThan(0);
    // Validatoraufrufe sind keine Modellrequests
    expect(h.ledger.listRequests(h.experimentId)).toHaveLength(5);
    expect(await noLeftovers()).toBe(true);
  }, 600_000);

  it("Bauzeit überschritten: limit_stopped, der vorhandene Stand wird trotzdem ausgeführt (v0.4.0, Konzept A7 „Abgelaufene Bauzeit“)", async () => {
    const { ctx } = await trialContext(h, { trialId: "t-a7-zeit", suiteDir: FIX, task: task({ build_minutes: 0.1 }) });
    h.fake.enqueue({ kind: "stream", id: "g1", usage: usage(500, 20), toolCalls: [call("s", "bash", { command: "sleep 60" })] }, { kind: "stream", id: "g2", usage: usage(500, 5), content: ["x"] });
    let executed = 0;
    const outcome = await new PiN8nAdapter({ catalog: async () => catalog, execution: { run: async () => (executed++, { kind: "completed" }) } }).run(ctx);
    expect(outcome).toEqual({ kind: "limit_stopped", reason: "Bauzeit abgelaufen (build_minutes 0.1)" });
    expect(executed).toBe(1);
    expect(await noLeftovers()).toBe(true);
  }, 120_000);
});
