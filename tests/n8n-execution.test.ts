// C.4/R3b ohne Docker: Ablauf der A7-Ausführungsphase gegen ein simuliertes docker (Reihenfolge, run.json,
// Statusabbildung, Schwärzung des Tokens, Aufräumen). Die echte Bewertungsinstanz prüft n8n-execution.mac.test.ts.
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type N8nBuild, N8nExecutionRun, type TaskEntry } from "../contracts/index.ts";
import type { TrialContext, TrialDiagnostics } from "../src/controller/screen.ts";
import { DockerN8nExecution, EXECUTION_DIR } from "../src/n8n/execution.ts";
import type { DockerCallOptions, DockerResult } from "../src/sandbox/docker.ts";

const FIX = resolve(import.meta.dirname, "fixtures/n8n-build");
const ZERO = "0".repeat(64);
const BUILD: N8nBuild = {
  artifact: "workflow.json",
  allowlist: { path: "allowed-nodes.json", sha256: ZERO },
  validator_max_calls: 5,
  build_minutes: 6,
  run_minutes: 4,
  placeholders: { base_url: "__T01_SERVICES_BASE_URL__", credential: "t01-services" },
  fixture_server: { entrypoint: "fixture-server.mjs", cases: { path: "cases.json", sha256: ZERO } },
};

interface Call {
  args: string[];
  input?: string;
}

/** Simuliertes docker: erkennt die Aufrufe der Ausführungsphase am Inhalt; Verhalten je Test überschreibbar. */
function fakeDocker(over: { importWorkflow?: DockerResult; credential?: DockerResult; webhook?: (payload: string) => DockerResult } = {}) {
  const calls: Call[] = [];
  const ok = (stdout = ""): DockerResult => ({ code: 0, stdout: Buffer.from(stdout), stderr: "" });
  let token = "";
  const fn = async (args: string[], opts: DockerCallOptions = {}): Promise<DockerResult> => {
    const input = opts.input === undefined ? undefined : String(opts.input);
    calls.push({ args, ...(input !== undefined ? { input } : {}) });
    const joined = args.join(" ");
    if (args[0] === "run" && args.includes("--network-alias")) {
      // Fixtureserver: schreibt wie der echte ein Protokoll (hier absichtlich mit Token) und einen Store
      token = args[args.indexOf("--token") + 1]!;
      const out = args.find((a) => a.endsWith(",dst=/out"))!.split(",")[1]!.slice(4);
      await writeFile(join(out, "fixture-log.jsonl"), `${JSON.stringify({ reset: "fall-1", seen: `Bearer ${token}` })}\n`);
      await writeFile(join(out, "store", "calls.json"), '["fall-1","fall-2"]');
      return ok();
    }
    if (joined.includes("import:credentials")) return over.credential ?? ok();
    if (joined.includes("import:workflow")) return over.importWorkflow ?? ok();
    if (joined.includes("tail -n 40")) return ok(`n8n-Log mit ${token}`);
    if (args[0] === "exec" && args.includes("-i") && joined.includes("/webhook/")) {
      return over.webhook?.(input ?? "") ?? ok(JSON.stringify({ status: 200, type: "application/json; charset=utf-8", body: `{"echo":${input},"t":"${token}"}` }));
    }
    return ok();
  };
  return { fn, calls, token: () => token };
}

describe("R3b: Ausführungsphase (simuliertes docker)", () => {
  let root: string;
  let workDir: string;
  let diag: TrialDiagnostics;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "t01-exec-"));
    workDir = join(root, "t-a7", "work");
    await mkdir(workDir, { recursive: true });
    diag = {};
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function ctx(signal = new AbortController().signal): TrialContext {
    const task = { task_id: "A7", runtime: "pi_n8n", n8n_build: BUILD } as unknown as TaskEntry;
    return {
      task, suiteDir: FIX, runId: "r", trialId: "t-a7", model: "m", workDir, proxyBaseUrl: "http://proxy", token: "x",
      maxOutputTokensPerRequest: 1000, thinking: { mode: "standard" }, signal, lastProxyStop: () => null,
      reportDiagnostics: (d) => Object.assign(diag, d),
    };
  }
  const runJson = async () => N8nExecutionRun.parse(JSON.parse(await readFile(join(workDir, EXECUTION_DIR, "run.json"), "utf8")));
  const exec = (d: ReturnType<typeof fakeDocker>, deadlineMs = Date.now() + 60_000) => new DockerN8nExecution({ dockerFn: d.fn }).run(ctx(), { build: BUILD, deadlineMs });

  it("Fälle in Reihenfolge mit je einem Reset; run.json vollständig; Token geschwärzt; alles aufgeräumt", async () => {
    await writeFile(join(workDir, "workflow.json"), await readFile(join(FIX, "workflow-ok.json")));
    await mkdir(join(workDir, EXECUTION_DIR));
    await writeFile(join(workDir, EXECUTION_DIR, "run.json"), '{"gefälscht":true}');
    const d = fakeDocker();
    expect(await exec(d)).toEqual({ kind: "completed" });

    // Reihenfolge: Reset fall-1, Aufruf fall-1, Reset fall-2, Aufruf fall-2
    const seq = d.calls
      .map((c) => c.args.join(" "))
      .filter((a) => a.includes("/__reset/") || (a.includes("/webhook/") && a.includes("method:'POST'")))
      .map((a) => (a.includes("/__reset/") ? `reset:${/__reset\/([a-z0-9-]+)/.exec(a)![1]}` : "webhook"));
    expect(seq).toEqual(["reset:fall-1", "webhook", "reset:fall-2", "webhook"]);
    const payloads = d.calls.filter((c) => c.input !== undefined && c.args.join(" ").includes("/webhook/")).map((c) => c.input);
    expect(payloads).toEqual(['{"q":"eins"}', '{"q":"zwei"}']);

    const r = await runJson();
    expect(r.preexisting_execution_removed).toBe(true);
    expect(r).toMatchObject({ artifact: { present: true, problem: null }, placeholder_present: true, import: { status: "ok" }, publish: { status: "ok" }, start: { status: "ok" }, webhook: { path: "t01-probe", registered: true, problem: null }, infra_error: null });
    expect(r.cases.map((c) => [c.case_id, c.status, c.http_status, c.content_type])).toEqual([
      ["fall-1", "done", 200, "application/json; charset=utf-8"],
      ["fall-2", "done", 200, "application/json; charset=utf-8"],
    ]);
    expect(r.cases[0]!.response).toContain('"echo":{"q":"eins"}');
    expect(r.n8n_log_tail).toBeNull();

    // Umgebungsbindung: Platzhalter ersetzt, feste ID, Nodes unverändert
    const imported = JSON.parse(d.calls.find((c) => c.args.join(" ").includes("import:workflow"))!.input!);
    expect(imported.id).toBe("t01WorkflowA0001");
    expect(imported.nodes[1].parameters.url).toBe("http://services:8080/search");
    expect(imported.nodes.map((n: { type: string }) => n.type)).toEqual(JSON.parse(await readFile(join(FIX, "workflow-ok.json"), "utf8")).nodes.map((n: { type: string }) => n.type));
    // Credential mit Bearer-Token aus derselben Ausführung
    expect(JSON.parse(d.calls.find((c) => c.args.join(" ").includes("import:credentials"))!.input!)[0]).toMatchObject({ id: "t01-services", type: "httpHeaderAuth", data: { name: "Authorization", value: `Bearer ${d.token()}` } });

    // Token in keiner Datei für den Grader
    const files = ["run.json", "fixture-log.jsonl", "store/calls.json"].map((f) => join(workDir, EXECUTION_DIR, f));
    for (const f of files) expect(await readFile(f, "utf8")).not.toContain(d.token());
    expect(await readFile(files[1]!, "utf8")).toContain("[t01-services-token]");
    expect(await readFile(files[2]!, "utf8")).toBe('["fall-1","fall-2"]');

    // Isolation der Bewertungsinstanz: internes Netz, gehärtet, kein Proxy
    expect(d.calls[0]!.args.slice(0, 3)).toEqual(["network", "create", "--internal"]);
    const n8nRun = d.calls.find((c) => c.args[0] === "run" && c.args.includes("--entrypoint"))!.args;
    for (const f of ["--read-only", "--cap-drop", "no-new-privileges", "1000:1000"]) expect(n8nRun).toContain(f);
    expect(n8nRun.join(" ")).not.toMatch(/PROXY|proxy:8080|host\.docker\.internal/i);
    const fxRun = d.calls.find((c) => c.args.includes("--network-alias"))!.args.join(" ");
    expect(fxRun).toContain(`src=${FIX},dst=/suite,readonly`);
    expect(fxRun).toContain("--control-port 8081");

    // Aufräumen: beide Container und das Netz
    const rmCall = d.calls.find((c) => c.args[0] === "rm")!.args;
    expect(rmCall.filter((a) => a.startsWith("t01-"))).toHaveLength(2);
    expect(d.calls.some((c) => c.args[0] === "network" && c.args[1] === "rm")).toBe(true);
    expect(diag.execution).toMatchObject({ cases: 2, done: 2, import: "ok", webhook_registered: true });
  });

  it("Abnahmetest 12 (Runner-Teil): kaputtes JSON endet completed; Import failed, alle Fälle not_run, run.json geschrieben", async () => {
    await writeFile(join(workDir, "workflow.json"), "{kaputt");
    const d = fakeDocker();
    expect(await exec(d)).toEqual({ kind: "completed" });
    const r = await runJson();
    expect(r.import.status).toBe("failed");
    expect(r.import.message).toContain("kein gültiges JSON");
    expect(r.publish.status).toBe("skipped");
    expect(r.cases.map((c) => [c.status, c.content_type])).toEqual([["not_run", null], ["not_run", null]]);
    expect(d.calls.some((c) => c.args.join(" ").includes("import:workflow"))).toBe(false);
    expect(d.calls.some((c) => c.args.join(" ").includes("/__reset/"))).toBe(false);
  });

  it("Importfehler in n8n: Meldung im Protokoll, keine Veröffentlichung, keine Fälle", async () => {
    await writeFile(join(workDir, "workflow.json"), await readFile(join(FIX, "workflow-ok.json")));
    const d = fakeDocker({ importWorkflow: { code: 1, stdout: Buffer.from(""), stderr: "An error occurred while importing workflows" } });
    expect(await exec(d)).toEqual({ kind: "completed" });
    const r = await runJson();
    expect(r.import).toEqual({ status: "failed", message: "An error occurred while importing workflows" });
    expect(r.publish.status).toBe("skipped");
    expect(r.webhook.registered).toBe(false);
    expect(r.cases.every((c) => c.status === "not_run")).toBe(true);
    expect(r.n8n_log_tail).toContain("[t01-services-token]");
    expect(d.calls.some((c) => c.args.join(" ").includes("publish:workflow"))).toBe(false);
  });

  it("fehlendes Artefakt und Symlink werden vermerkt, nicht gelesen", async () => {
    expect(await exec(fakeDocker())).toEqual({ kind: "completed" });
    expect((await runJson()).artifact).toMatchObject({ present: false, problem: "Datei fehlt" });
    await writeFile(join(root, "aussen.json"), await readFile(join(FIX, "workflow-ok.json")));
    await symlink(join(root, "aussen.json"), join(workDir, "workflow.json"));
    expect(await exec(fakeDocker())).toEqual({ kind: "completed" });
    expect((await runJson()).artifact).toMatchObject({ present: false, problem: "keine reguläre Datei", sha256: null });
  });

  it("Arbeitsordner unter einem Symlink-Pfad (wie /var → /private/var auf macOS): Artefakt wird gelesen", async () => {
    await writeFile(join(workDir, "workflow.json"), await readFile(join(FIX, "workflow-ok.json")));
    await symlink(root, join(root, "..", `${root.split("/").pop()}-link`));
    const linked = join(root, "..", `${root.split("/").pop()}-link`, "t-a7", "work");
    try {
      const c = { ...ctx(), workDir: linked };
      expect(await new DockerN8nExecution({ dockerFn: fakeDocker().fn }).run(c, { build: BUILD, deadlineMs: Date.now() + 60_000 })).toEqual({ kind: "completed" });
      expect((await runJson()).artifact).toMatchObject({ present: true, problem: null });
      expect((await runJson()).import.status).toBe("ok");
    } finally {
      await rm(join(root, "..", `${root.split("/").pop()}-link`), { force: true });
    }
  });

  it("Webhook nicht nach Vertrag (GET): Import läuft, Fälle nicht", async () => {
    const wf = JSON.parse(await readFile(join(FIX, "workflow-ok.json"), "utf8"));
    wf.nodes[0].parameters.httpMethod = "GET";
    await writeFile(join(workDir, "workflow.json"), JSON.stringify(wf));
    const d = fakeDocker();
    expect(await exec(d)).toEqual({ kind: "completed" });
    const r = await runJson();
    expect(r.import.status).toBe("ok");
    expect(r.webhook).toMatchObject({ registered: false, problem: "Webhook-Methode ist nicht POST" });
    expect(r.cases.every((c) => c.status === "not_run")).toBe(true);
  });

  it("Zeitüberschreitung und fehlende Antwort je Fall", async () => {
    await writeFile(join(workDir, "workflow.json"), await readFile(join(FIX, "workflow-ok.json")));
    const d = fakeDocker({
      webhook: (p) => (p.includes("eins") ? { code: 0, stdout: Buffer.from('{"timeout":true}'), stderr: "" } : { code: 0, stdout: Buffer.from('{"status":null,"body":"Error: socket hang up"}'), stderr: "" }),
    });
    expect(await exec(d)).toEqual({ kind: "completed" });
    const r = await runJson();
    expect(r.cases.map((c) => [c.status, c.http_status])).toEqual([["timeout", null], ["error", null]]);
    expect(r.n8n_log_tail).not.toBeNull();
  });

  it("Umgebungsfehler (Credential-Import): infra_error, run.json mit Grund und allen Fällen not_run", async () => {
    await writeFile(join(workDir, "workflow.json"), await readFile(join(FIX, "workflow-ok.json")));
    const d = fakeDocker({ credential: { code: 1, stdout: Buffer.from(""), stderr: "kaputt" } });
    const out = await exec(d);
    expect(out.kind).toBe("infra_error");
    const r = await runJson();
    expect(r.infra_error).toContain("Credential-Import fehlgeschlagen");
    expect(r.cases.map((c) => c.status)).toEqual(["not_run", "not_run"]);
    expect(d.calls.some((c) => c.args[0] === "rm")).toBe(true);
  });

  it("abgelaufene Ausführungsfrist: completed ohne Fälle; Trialabbruch: limit_stopped", async () => {
    await writeFile(join(workDir, "workflow.json"), await readFile(join(FIX, "workflow-ok.json")));
    expect(await exec(fakeDocker(), Date.now() - 1)).toEqual({ kind: "completed" });
    expect((await runJson()).cases.every((c) => c.status === "not_run")).toBe(true);

    const abort = new AbortController();
    const d = fakeDocker();
    const p = new DockerN8nExecution({ dockerFn: async (a, o) => (a[0] === "run" && a.includes("--entrypoint") && abort.abort(), d.fn(a, o)) }).run(ctx(abort.signal), { build: BUILD, deadlineMs: Date.now() + 60_000 });
    expect(await p).toEqual({ kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" });
    expect(await lstat(join(workDir, EXECUTION_DIR, "run.json"))).toBeTruthy();
    expect(dirname(workDir)).toBe(join(root, "t-a7"));
  });
});
