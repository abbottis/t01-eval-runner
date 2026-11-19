// C.4/R3a: A7-Bauphase ohne Docker. Vertrag n8n_build, statische Workflow-Prüfung, Validatorwerkzeug
// (Zählung, Ablehnung ab Aufruf max+1, Protokoll), Validierungsinstanz mit simuliertem docker und das Werkzeug in Pi.
// Echter Import in n8n 2.44.5 und Bauphase im Container: tests/n8n-validator.mac.test.ts.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type N8nBuild, SuiteManifest } from "../contracts/index.ts";
import { validatePromptLine, validateTool, VALIDATE_TOOL } from "../src/n8n/pi-n8n-adapter.ts";
import { cleanN8nMessage, DockerN8nImportBackend, type ImportResult, loadN8nCatalog, type N8nImportBackend, prepareForImport, resolveWorkPath, SERVICES_BASE_URL, WorkflowValidator } from "../src/n8n/validator.ts";
import { checkWorkflow, formatFindings, type N8nNodeCatalog } from "../src/n8n/workflow-check.ts";
import { WORKFLOW_ID } from "../src/n8n/adapter.ts";
import { piSystemPrompt } from "../src/pi/adapter.ts";
import { createPiTrialSession, type PiTrialSession } from "../src/pi/trial-session.ts";
import { loadSuite, SuiteContractError } from "../src/suite/load.ts";
import { sha256File } from "../src/suite/package-hash.ts";
import { FakeExecutor } from "./fakes/fake-executor.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";

const FIX = new URL("./fixtures/n8n-build/", import.meta.url).pathname;
const SUITE_MINI = new URL("./fixtures/suite-mini/", import.meta.url).pathname;
const CATALOG: N8nNodeCatalog = { "n8n-nodes-base.webhook": [1, 1.1, 2, 2.1], "n8n-nodes-base.httpRequest": [1, 2, 3, 4, 4.1, 4.2], "n8n-nodes-base.set": [3, 3.4], "n8n-nodes-base.stickyNote": [1], "n8n-nodes-base.code": [1, 2] };
const ALLOW = ["n8n-nodes-base.webhook", "n8n-nodes-base.httpRequest", "n8n-nodes-base.set", "n8n-nodes-base.stickyNote"];
const BUILD: N8nBuild = {
  artifact: "workflow.json",
  allowlist: { path: "tasks/a7/allowed-nodes.json", sha256: "0".repeat(64) },
  validator_max_calls: 5,
  build_minutes: 6,
  run_minutes: 4,
  placeholders: { base_url: "__T01_SERVICES_BASE_URL__", credential: "t01-services" },
  fixture_server: { entrypoint: "graders/a7/fixture-server.mjs", cases: { path: "graders/a7/cases.json", sha256: "0".repeat(64) } },
};
const OPTS = { catalog: CATALOG, allowlist: ALLOW, baseUrlPlaceholder: "__T01_SERVICES_BASE_URL__", credential: "t01-services", n8nVersion: "2.44.5" };
const okText = () => readFile(join(FIX, "workflow-ok.json"), "utf8");
const mutate = async (fn: (wf: any) => void) => {
  const wf = JSON.parse(await okText());
  fn(wf);
  return JSON.stringify(wf);
};
const codes = (t: string) => checkWorkflow(t, OPTS).map((f) => f.code);

describe("R3a: Vertrag n8n_build", () => {
  async function manifestWithA7(build: Partial<N8nBuild> = {}, over: Record<string, unknown> = {}) {
    const m = JSON.parse(await readFile(join(SUITE_MINI, "manifest.json"), "utf8"));
    m.tasks.push({ ...m.tasks[1], task_id: "A7", runtime: "pi_n8n", n8n_build: { ...BUILD, ...build }, ...over });
    return m;
  }
  it("nimmt einen vollständigen Eintrag an", async () => {
    expect(SuiteManifest.parse(await manifestWithA7()).tasks[2]!.n8n_build!.validator_max_calls).toBe(5);
  });
  it("verlangt n8n_build bei pi_n8n und lehnt es anderswo ab", async () => {
    const m = await manifestWithA7();
    delete m.tasks[2].n8n_build;
    expect(JSON.stringify(SuiteManifest.safeParse(m).error?.issues)).toContain("braucht n8n_build");
    const m2 = await manifestWithA7();
    m2.tasks[0].n8n_build = BUILD;
    expect(JSON.stringify(SuiteManifest.safeParse(m2).error?.issues)).toContain("gilt nur für runtime pi_n8n");
  });
  it("höchstens 5 Validatoraufrufe, Bau- plus Ausführungszeit innerhalb max_minutes, Platzhalterformat", async () => {
    expect(SuiteManifest.safeParse(await manifestWithA7({ validator_max_calls: 6 })).success).toBe(false);
    expect(JSON.stringify(SuiteManifest.safeParse(await manifestWithA7({ build_minutes: 7 })).error?.issues)).toContain("übersteigen max_minutes");
    expect(SuiteManifest.safeParse(await manifestWithA7({ placeholders: { base_url: "BASE", credential: "t01-services" } })).success).toBe(false);
  });

  describe("Laden mit Prüfsummen", () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "t01-a7-suite-"));
      await cp(SUITE_MINI, dir, { recursive: true });
      await cp(join(FIX, "allowed-nodes.json"), join(dir, "allowed-nodes.json"));
      await cp(join(FIX, "cases.json"), join(dir, "cases.json"));
      await writeFile(join(dir, "fixture-server.mjs"), "// Platzhalter\n");
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });
    async function write(build: Partial<N8nBuild>) {
      const m = await manifestWithA7({
        allowlist: { path: "allowed-nodes.json", sha256: await sha256File(join(dir, "allowed-nodes.json")) },
        fixture_server: { entrypoint: "fixture-server.mjs", cases: { path: "cases.json", sha256: await sha256File(join(dir, "cases.json")) } },
        ...build,
      });
      await writeFile(join(dir, "manifest.json"), JSON.stringify(m));
    }
    it("lädt eine Suite mit A7", async () => {
      await write({});
      expect((await loadSuite({ dir, devMode: true })).manifest.tasks.map((t) => t.task_id)).toContain("A7");
    });
    it("stoppt bei falscher Prüfsumme, fehlendem Fixtureserver, ungültiger Allowlist oder ungültigen Fällen", async () => {
      await write({ fixture_server: { entrypoint: "fehlt.mjs", cases: { path: "cases.json", sha256: "1".repeat(64) } } });
      const e = await loadSuite({ dir, devMode: true }).catch((x) => x);
      expect(e).toBeInstanceOf(SuiteContractError);
      expect(e.message).toContain("Prüfsumme weicht ab: cases.json");
      expect(e.message).toContain("Fixtureserver fehlt");
      await writeFile(join(dir, "allowed-nodes.json"), '{"nodes":["x"]}');
      await write({});
      expect((await loadSuite({ dir, devMode: true }).catch((x) => x)).message).toContain("Allowlist ungültig");
      await writeFile(join(dir, "cases.json"), '{"cases_version":1,"cases":[{"case_id":"a","payload":1,"timeout_seconds":5},{"case_id":"a","payload":2,"timeout_seconds":5}]}');
      await write({});
      expect((await loadSuite({ dir, devMode: true }).catch((x) => x)).message).toContain("Fälle ungültig: cases.json");
    });
  });
});

describe("R3a: statische Workflow-Prüfung", () => {
  it("gültiger Platzhalter-Workflow ohne Befund", async () => {
    expect(checkWorkflow(await okText(), OPTS)).toEqual([]);
  });
  it("kaputtes JSON und kaputte Struktur", async () => {
    expect(codes("{nicht json")).toEqual(["invalid_json"]);
    expect(codes(await readFile(join(FIX, "workflow-kaputt.json"), "utf8"))).toEqual(["invalid_structure"]);
  });
  it("unbekannter Typ, nicht verfügbare typeVersion, nicht freigegeben", async () => {
    expect(codes(await mutate((w) => (w.nodes[1].type = "n8n-nodes-base.gibtEsNicht")))).toEqual(expect.arrayContaining(["unknown_node_type", "node_not_allowed"]));
    expect(codes(await mutate((w) => (w.nodes[1].typeVersion = 9)))).toEqual(["unavailable_type_version"]);
    expect(codes(await mutate((w) => (w.nodes[1].type = "n8n-nodes-base.code") && (w.nodes[1].typeVersion = 2)))).toEqual(["node_not_allowed"]);
    // Sticky Notes unterliegen der Allowlist (Abstimmung Suite, Punkt e), nur nicht der Eingangsregel
    expect(checkWorkflow(await okText(), { ...OPTS, allowlist: ALLOW.filter((a) => !a.includes("sticky")) }).map((f) => f.code)).toEqual(["node_not_allowed"]);
  });
  it("Verbindungen: fehlendes Ziel, fehlende Quelle, Node ohne Eingang, doppelter Name", async () => {
    expect(codes(await mutate((w) => (w.connections.Start.main[0][0].node = "Weg")))).toEqual(expect.arrayContaining(["dangling_connection", "unconnected_node"]));
    expect(codes(await mutate((w) => (w.connections.Geist = { main: [[{ node: "Suche" }]] })))).toEqual(["dangling_connection"]);
    expect(codes(await mutate((w) => (w.connections = {})))).toEqual(["unconnected_node"]);
    expect(codes(await mutate((w) => (w.nodes[2].name = "Suche")))).toContain("duplicate_node_name");
  });
  it("Webhook: Anzahl, Methode, Antwortmodus", async () => {
    expect(codes(await mutate((w) => w.nodes.push({ ...w.nodes[0], name: "Start2" })))).toContain("webhook_count");
    expect(codes(await mutate((w) => delete w.nodes[0].parameters.httpMethod))).toEqual(["webhook_method"]);
    expect(codes(await mutate((w) => (w.nodes[0].parameters.responseMode = "onReceived")))).toEqual(["webhook_response_mode"]);
  });
  it("Credentials und Platzhalter", async () => {
    expect(codes(await mutate((w) => (w.nodes[1].credentials.httpHeaderAuth = { id: "anders", name: "anders" })))).toEqual(["unexpected_credential", "credential_missing"]);
    expect(codes(await mutate((w) => (w.nodes[1].parameters.url = "http://localhost/search")))).toEqual(["placeholder_missing"]);
    expect(codes(await mutate((w) => (w.nodes[1].parameters.url += "?k=__T01_PROXY_BASE_URL__")))).toEqual(["unknown_placeholder"]);
  });
  it("eine Zeile je Befund, ohne Prüffälle", async () => {
    const lines = formatFindings(checkWorkflow(await mutate((w) => (w.nodes[1].typeVersion = 9)), OPTS));
    expect(lines).toEqual(["- unavailable_type_version (Suche): typeVersion 9 von n8n-nodes-base.httpRequest ist in n8n 2.44.5 nicht verfügbar (verfügbar: 1, 2, 3, 4, 4.1, 4.2)"]);
  });
});

class FakeBackend implements N8nImportBackend {
  readonly received: string[] = [];
  constructor(private readonly result: ImportResult = { status: "ok", message: "" }) {}
  async importAndPublish(json: string): Promise<ImportResult> {
    this.received.push(json);
    return this.result;
  }
}

describe("R3a: Validatorwerkzeug (Abnahmetest 28, Zählung und Protokoll)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "t01-validator-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const make = async (backend: N8nImportBackend = new FakeBackend()) => {
    const ex = new FakeExecutor();
    await ex.writeFile("/work/workflow.json", await okText());
    const logFile = join(dir, "n8n", "validator.jsonl");
    return { ex, logFile, v: new WorkflowValidator({ build: BUILD, catalog: CATALOG, allowlist: ALLOW, executor: ex, backend, logFile, now: () => Date.parse("2026-11-19T20:00:00Z") }) };
  };
  const log = async (f: string) => (await readFile(f, "utf8")).trim().split("\n").map((l) => JSON.parse(l));

  it("fünf Aufrufe mit Import, der sechste abgelehnt ohne Import; jeder Aufruf protokolliert", async () => {
    const backend = new FakeBackend();
    const { v, logFile } = await make(backend);
    for (let i = 1; i <= 5; i++) {
      const r = await v.validate("workflow.json");
      expect(r.status).toBe("ok");
      expect(r.text).toContain(`Validierung ${i} von 5: Import und Veröffentlichung in n8n 2.44.5: ok.`);
    }
    const sixth = await v.validate("workflow.json");
    expect(sixth.status).toBe("rejected");
    expect(sixth.text).toContain("abgelehnt");
    expect(backend.received).toHaveLength(5);
    expect(v.callCount).toBe(6);
    expect(v.importCount).toBe(5);
    const entries = await log(logFile);
    expect(entries.map((e) => [e.call, e.status])).toEqual([[1, "ok"], [2, "ok"], [3, "ok"], [4, "ok"], [5, "ok"], [6, "rejected"]]);
    expect(entries[0]).toMatchObject({ started_at: "2026-11-19T20:00:00.000Z", path: "workflow.json", import_status: "ok" });
    expect(entries[0].file_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(entries[0].duration_ms).toBeGreaterThanOrEqual(0);
    expect(entries[0].result_chars).toBeGreaterThan(0);
    expect(entries[5]).toMatchObject({ path: null, import_status: null });
  });

  it("gleichzeitige Aufrufe (mehrere Werkzeugaufrufe in einer Antwort) laufen nacheinander; Protokoll in Aufrufreihenfolge", async () => {
    let active = 0;
    let maxActive = 0;
    const slow: N8nImportBackend = {
      async importAndPublish() {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return { status: "ok", message: "" };
      },
    };
    const { v, logFile } = await make(slow);
    for (let i = 0; i < 3; i++) await v.validate("workflow.json");
    const r = await Promise.all([4, 5, 6].map(() => v.validate("workflow.json")));
    expect(r.map((x) => x.status)).toEqual(["ok", "ok", "rejected"]);
    expect(maxActive).toBe(1);
    expect((await log(logFile)).map((e) => [e.call, e.status])).toEqual([[1, "ok"], [2, "ok"], [3, "ok"], [4, "ok"], [5, "ok"], [6, "rejected"]]);
  });

  it("bindet nur die Umgebung: Platzhalter ersetzt, feste ID, sonst unverändert", async () => {
    const backend = new FakeBackend();
    const { v } = await make(backend);
    await v.validate("/work/workflow.json");
    const sent = JSON.parse(backend.received[0]!);
    expect(sent.id).toBe(WORKFLOW_ID);
    expect(sent.nodes[1].parameters.url).toBe(`${SERVICES_BASE_URL}/search`);
    const orig = JSON.parse(await okText());
    expect({ ...sent, id: undefined, nodes: sent.nodes.map((n: any) => ({ ...n, parameters: { ...n.parameters, url: undefined } })) }).toEqual({
      ...orig,
      id: undefined,
      nodes: orig.nodes.map((n: any) => ({ ...n, parameters: { ...n.parameters, url: undefined } })),
    });
    expect(prepareForImport('{"a":"__X__"}', "__X__")).toBe(`{"a":"${SERVICES_BASE_URL}","id":"${WORKFLOW_ID}"}`);
  });

  it("Pfad außerhalb /work, fehlende Datei und ungültiges JSON: kein Import, Aufruf zählt", async () => {
    const backend = new FakeBackend();
    const { v, ex } = await make(backend);
    expect((await v.validate("../etc/passwd")).text).toContain("nicht im Arbeitsverzeichnis");
    expect((await v.validate("/etc/passwd")).status).toBe("import_error");
    expect((await v.validate("fehlt.json")).text).toContain("nicht lesbar");
    await ex.writeFile("/work/kaputt.json", "{");
    const r = await v.validate("kaputt.json");
    expect(r.text).toContain("- invalid_json");
    expect(backend.received).toHaveLength(0);
    expect(v.callCount).toBe(4);
    expect(resolveWorkPath("a/../../x")).toBeNull();
    expect(resolveWorkPath("sub/w.json")).toBe("/work/sub/w.json");
  });

  it("Befunde und Importfehler als Klartext, eine Zeile je Befund", async () => {
    const { v, ex } = await make(new FakeBackend({ status: "import_error", message: "import:workflow: Error: x" }));
    await ex.writeFile("/work/workflow.json", await mutate((w) => (w.nodes[1].typeVersion = 9)));
    const r = await v.validate("workflow.json");
    expect(r.status).toBe("import_error");
    expect(r.text.split("\n")).toEqual([
      "Validierung 1 von 5: Import in n8n 2.44.5 fehlgeschlagen: import:workflow: Error: x",
      "Befunde (1):",
      "- unavailable_type_version (Suche): typeVersion 9 von n8n-nodes-base.httpRequest ist in n8n 2.44.5 nicht verfügbar (verfügbar: 1, 2, 3, 4, 4.1, 4.2)",
    ]);
  });

  it("Fehler der Prüfumgebung: Status error, technischer Hinweis", async () => {
    const { v, logFile } = await make(new FakeBackend({ status: "error", message: "docker weg" }));
    const r = await v.validate("workflow.json");
    expect(r.status).toBe("error");
    expect(r.text).toContain("technischer Fehler der Prüfumgebung");
    expect((await log(logFile))[0].status).toBe("error");
  });
});

describe("R3a: Validierungsinstanz (simuliertes docker)", () => {
  const run = (code: number, stderr = "") => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const fn = (async (args: string[], o: { input?: string } = {}) => {
      calls.push({ args, ...(o.input !== undefined ? { input: String(o.input) } : {}) });
      return { code: args[0] === "rm" ? 0 : code, stdout: Buffer.from(""), stderr };
    }) as any;
    return { calls, fn };
  };
  it("frischer Container ohne Netz, nicht-root, read-only; Credential und Workflow über stdin", async () => {
    const { calls, fn } = run(0);
    const r = await new DockerN8nImportBackend({ credential: "t01-services", dockerFn: fn }).importAndPublish(prepareForImport(await okText(), "__T01_SERVICES_BASE_URL__"));
    expect(r).toEqual({ status: "ok", message: "" });
    const s = calls[0]!.args.join(" ");
    for (const part of ["run --rm -i", "--network none", "--read-only", "--cap-drop ALL", "--user 1000:1000", "import:workflow", "publish:workflow", "N8N_BLOCK_ENV_ACCESS_IN_NODE=true", "/home/node/.n8n:rw,nosuid,nodev,size=256m,uid=1000,gid=1000"]) expect(s).toContain(part);
    expect(s).toMatch(/n8nio\/n8n:2\.44\.5@sha256:/);
    const input = JSON.parse(calls[0]!.input!);
    expect(input.c[0]).toMatchObject({ id: "t01-services", type: "httpHeaderAuth" });
    expect(input.w.id).toBe(WORKFLOW_ID);
    expect(calls.at(-1)!.args[0]).toBe("rm");
  });
  it("ordnet Fehlschritte zu: import/publish = Workflow, sonst Umgebung", async () => {
    const b = (code: number, err: string) => new DockerN8nImportBackend({ credential: "t01-services", dockerFn: run(code, err).fn }).importAndPublish("{}");
    expect(await b(92, "T01_STEP=import\nError: Workflow has no nodes")).toEqual({ status: "import_error", message: "import:workflow: Error: Workflow has no nodes" });
    expect((await b(93, "T01_STEP=publish\nboom")).status).toBe("import_error");
    expect((await b(91, "T01_STEP=credentials\nx")).status).toBe("error");
    expect((await b(125, "docker: Error")).status).toBe("error");
    expect(cleanN8nMessage("T01_STEP=x\n\n a \n b")).toBe("a | b");
  });
  it("liest den Node-Katalog ohne Netz und verlangt den Webhook-Node", async () => {
    const ok = (async () => ({ code: 0, stdout: Buffer.from(JSON.stringify(CATALOG)), stderr: "" })) as any;
    expect(await loadN8nCatalog({ dockerFn: ok })).toEqual(CATALOG);
    const empty = (async () => ({ code: 0, stdout: Buffer.from("{}"), stderr: "" })) as any;
    await expect(loadN8nCatalog({ dockerFn: empty })).rejects.toThrow(/webhook fehlt/);
  });
});

describe("R3a: validate_workflow in Pi (simulierter Provider)", () => {
  let h: Harness;
  let pi: PiTrialSession | undefined;
  let dir: string;
  beforeEach(async () => {
    h = await createHarness();
    dir = await mkdtemp(join(tmpdir(), "t01-pi-validate-"));
  });
  afterEach(async () => {
    await pi?.dispose();
    pi = undefined;
    await h.cleanup();
    await rm(dir, { recursive: true, force: true });
  });
  const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });

  it("Werkzeug wird angeboten, läuft im Runner, Ergebnis geht an das Modell; Aufrufe sind keine Requests", async () => {
    const token = h.addTrial({ trial_id: "t-a7" });
    const ex = new FakeExecutor();
    await ex.writeFile("/work/workflow.json", await okText());
    const backend = new FakeBackend();
    const v = new WorkflowValidator({ build: BUILD, catalog: CATALOG, allowlist: ALLOW, executor: ex, backend, logFile: join(dir, "validator.jsonl") });
    h.fake.enqueue(
      { kind: "stream", id: "g-1", usage: usage(300, 20), toolCalls: [{ id: "v1", name: VALIDATE_TOOL, arguments: JSON.stringify({ path: "workflow.json" }) }, { id: "v2", name: VALIDATE_TOOL, arguments: JSON.stringify({ path: "workflow.json" }) }] },
      { kind: "stream", id: "g-2", usage: usage(400, 5), content: ["fertig"] },
    );
    pi = await createPiTrialSession({
      proxyBaseUrl: h.proxyUrl,
      token,
      trialMaxOutputTokens: 30_000,
      executor: ex,
      systemPrompt: piSystemPrompt(undefined, [validatePromptLine(BUILD)]),
      thinkingLevel: "off",
      model: { reasoning: false },
      extraTools: [validateTool(v, BUILD)],
    });
    await pi.session.prompt("Baue den Workflow.");
    const first = h.fake.requests[0]!.body;
    expect(first.tools.map((t: any) => t.function.name).sort()).toEqual(["bash", "edit", "read", "validate_workflow", "write"]);
    expect(first.messages[0].content).toContain("Zusätzlich: validate_workflow({ path })");
    expect(first.messages[0].content).toContain("Höchstens 5 Aufrufe.");
    expect(JSON.stringify(h.fake.requests[1]!.body.messages)).toContain("Validierung 2 von 5");
    expect(backend.received).toHaveLength(2);
    // Zwei Validatoraufrufe, aber nur zwei Modellrequests im Kostenbuch
    expect(h.ledger.listRequests(h.experimentId)).toHaveLength(2);
  });
});
