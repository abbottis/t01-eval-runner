// C.4/R1: Werkzeuge je Aufgabe (Manifest `tools`, A4 „Pi, begrenzte Tools“).
// Vertrag, Rahmen-Systemprompt und Pi gegen den simulierten Provider; kein Docker, Teil der CI.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FxRate, SuiteManifest } from "../contracts/index.ts";
import { type AdapterOutcome, runScreen, type TaskAdapter, type TrialContext } from "../src/controller/screen.ts";
import { PI_SYSTEM_PROMPT, piSystemPrompt } from "../src/pi/adapter.ts";
import { createPiTrialSession, PI_TOOLS, type PiTrialSession, resolvePiTools } from "../src/pi/trial-session.ts";
import { parseProfile } from "../src/profile/load.ts";
import { loadSuite } from "../src/suite/load.ts";
import { FakeExecutor } from "./fakes/fake-executor.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";
import { createHarness, type Harness, TEST_PRICE } from "./fakes/harness.ts";

const SUITE_DIR = new URL("./fixtures/suite-mini/", import.meta.url).pathname;
const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });

async function baseManifest(): Promise<Record<string, any>> {
  return JSON.parse(await readFile(join(SUITE_DIR, "manifest.json"), "utf8"));
}

describe("R1: Vertrag `tools`", () => {
  it("nimmt eine Teilmenge an und lässt das Feld weg wie bisher", async () => {
    const m = await baseManifest();
    m.tasks[0].tools = ["read", "write", "edit"];
    const parsed = SuiteManifest.parse(m);
    expect(parsed.tasks[0]!.tools).toEqual(["read", "write", "edit"]);
    expect(parsed.tasks[1]!.tools).toBeUndefined();
  });

  it.each([
    ["leere Liste", []],
    ["Doppelung", ["read", "read"]],
    ["unbekanntes Werkzeug", ["read", "grep"]],
  ])("lehnt %s ab", async (_name, tools) => {
    const m = await baseManifest();
    m.tasks[0].tools = tools;
    expect(SuiteManifest.safeParse(m).success).toBe(false);
  });

  it("lehnt `tools` bei runtime n8n ab", async () => {
    const m = await baseManifest();
    m.tasks[0].runtime = "n8n";
    m.tasks[0].workflow = m.tasks[0].briefing;
    m.tasks[0].tools = ["read"];
    const r = SuiteManifest.safeParse(m);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("tools gilt nur für Pi-Wege");
  });
});

describe("R1: Rahmen-Systemprompt nennt nur freigegebene Werkzeuge", () => {
  it("ohne Angabe alle vier, wie bisher", () => {
    expect(PI_SYSTEM_PROMPT).toContain("Werkzeuge: read, write, edit und bash (Shell im Arbeitsverzeichnis).");
    expect(piSystemPrompt()).toBe(PI_SYSTEM_PROMPT);
  });

  it("ohne bash keine Shell", () => {
    const p = piSystemPrompt(["read", "write", "edit"]);
    expect(p).toContain("Werkzeuge: read, write und edit.");
    expect(p).not.toContain("bash");
    expect(p).not.toContain("Shell");
  });

  it("Reihenfolge fest, unabhängig vom Manifest", () => {
    expect(resolvePiTools(["edit", "read"])).toEqual(["read", "edit"]);
    expect(piSystemPrompt(["write"])).toContain("Werkzeuge: write.");
  });
});

describe("R1: Pi mit begrenzten Werkzeugen", () => {
  let h: Harness;
  let pi: PiTrialSession | undefined;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await pi?.dispose();
    pi = undefined;
    await h.cleanup();
  });

  it("führt einen Aufruf eines nicht freigegebenen Werkzeugs nicht aus", async () => {
    const token = h.addTrial({ trial_id: "t-a4" });
    const ex = new FakeExecutor(() => ({ output: "sollte nie laufen", exitCode: 0 }));
    h.fake.enqueue(
      // Modell versucht bash, obwohl nur read, write und edit freigegeben sind
      { kind: "stream", id: "g-1", usage: usage(200, 20), toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: "cat /etc/passwd" }) }] },
      { kind: "stream", id: "g-2", usage: usage(250, 10), toolCalls: [{ id: "c2", name: "write", arguments: JSON.stringify({ path: "out.json", content: "{}\n" }) }] },
      { kind: "stream", id: "g-3", usage: usage(260, 5), content: ["fertig"] },
    );
    pi = await createPiTrialSession({
      proxyBaseUrl: h.proxyUrl,
      token,
      trialMaxOutputTokens: 16_000,
      executor: ex,
      systemPrompt: piSystemPrompt(["read", "write", "edit"]),
      thinkingLevel: "off",
      model: { reasoning: false },
      tools: ["read", "write", "edit"],
    });
    expect(pi.session.getActiveToolNames().sort()).toEqual(["edit", "read", "write"]);
    await pi.session.prompt("Bearbeite die Notizen.");

    // bash lief nicht: kein exec im Arbeitsbereich; das erlaubte write lief
    expect(ex.calls.filter((c) => c.op === "exec")).toEqual([]);
    expect(ex.files.get("/work/out.json")?.toString()).toBe("{}\n");
    // Dem Modell wurden nur drei Werkzeuge angeboten, und es bekam für bash einen Fehler zurück
    for (const r of h.fake.requests.filter((r) => r.path.endsWith("/chat/completions"))) {
      expect(r.body.tools.map((t: any) => t.function.name).sort()).toEqual(["edit", "read", "write"]);
    }
    const toolResult = h.fake.requests[1]!.body.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "c1");
    expect(toolResult).toBeDefined();
    expect(JSON.stringify(toolResult)).not.toContain("sollte nie laufen");
    expect(JSON.stringify(toolResult).toLowerCase()).toMatch(/not found|unknown|nicht/);
  });

  it("ohne `tools` bleiben alle vier registriert", async () => {
    const token = h.addTrial();
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: new FakeExecutor(), systemPrompt: "x", thinkingLevel: "off" });
    expect(pi.session.getActiveToolNames().sort()).toEqual([...PI_TOOLS].sort());
  });
});

describe("R1: freigegebene Werkzeuge im Ergebnisdatensatz", () => {
  let dir: string;
  let fake: FakeOpenRouter;
  let fakeUrl: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "t01-tools-"));
    fake = new FakeOpenRouter();
    fakeUrl = await fake.start();
  });
  afterEach(async () => {
    await fake.stop();
    await rm(dir, { recursive: true, force: true });
  });

  /** Meldet Diagnosewerte wie der PiAdapter und endet dann mit einer Grenze: Diagnose bleibt trotzdem erhalten. */
  class DiagAdapter implements TaskAdapter {
    async run(ctx: TrialContext): Promise<AdapterOutcome> {
      ctx.reportDiagnostics?.({ tools: ["read", "write", "edit"] });
      return { kind: "limit_stopped", reason: "request_limit" };
    }
  }

  it("schreibt `diagnostics.tools` in results.json, auch ohne Bewertung", async () => {
    const profile = parseProfile(await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8"));
    const res = await runScreen({
      profile,
      suite: await loadSuite({ dir: SUITE_DIR, devMode: true }),
      suiteDir: SUITE_DIR,
      price: TEST_PRICE,
      fx: FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-11-19T08:00:00Z" }),
      apiKey: "sk-test-not-real",
      upstreamBaseUrl: fakeUrl,
      adapters: { pi: new DiagAdapter() },
      planned: { judge_eur: 0, setup_eur: 0 },
      outRoot: dir,
      runner: { version: "0.0.0", commit: "b".repeat(40) },
      reconcileSleep: async () => {},
      taskIds: ["A2"],
    });
    expect(res.trials[0]).toMatchObject({ status: "limit_stopped", diagnostics: { tools: ["read", "write", "edit"] } });
    const results = JSON.parse(await readFile(join(res.out_dir, "results.json"), "utf8"));
    // v0.4.0: Der Versuch endete an einem Aufgabenlimit; ohne Grader bleibt er ohne Bewertung
    expect(results.trials[0].diagnostics).toEqual({ tools: ["read", "write", "edit"], limit_reached: true });
    expect(results.trials[0].grade).toBeNull();
  });
});
