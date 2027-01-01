// Abnahmetest 47 (Konzept 1.7, 6.3 und 9): Ein Versuch, der an Request-, Input-, Output- oder Zeitlimit endet, wird
// von allen Prüfern bewertet, bleibt nicht bestanden und trägt den Vermerk „Limit erreicht“. Ein Versuch mit
// überschrittenem Outputrahmen oder nach Budgetstopp bleibt ohne Bewertung.
// Screen mit simulierten Adaptern gegen den simulierten Provider; kein Docker.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FxRate, type N8nBuild } from "../contracts/index.ts";
import { OUTPUT_OVERRUN_REASON } from "../src/accounting/ledger.ts";
import { gradesLimitsItself } from "../src/cli/grade-aborted-run.ts";
import { BUILD_TIME_REASON, EMPTY_STAGE_REASON, isTaskLimit, isTimeLimit, TIME_LIMIT_REASON } from "../src/controller/limit-stop.ts";
import { type AdapterOutcome, type Grader, runScreen, type ScreenOptions, type TaskAdapter, type TrialContext } from "../src/controller/screen.ts";
import { PiN8nAdapter } from "../src/n8n/pi-n8n-adapter.ts";
import { parseProfile } from "../src/profile/load.ts";
import { loadSuite } from "../src/suite/load.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";
import { createHarness, type Harness, MSG, TEST_PRICE } from "./fakes/harness.ts";
import { trialContext, ZERO_SHA } from "./fakes/trial-context.ts";

const SUITE_DIR = new URL("./fixtures/suite-mini/", import.meta.url).pathname;
const FX = FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-10-21T08:00:00Z" });
const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });

let dir: string;
let fake: FakeOpenRouter;
let fakeUrl: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-limit-"));
  fake = new FakeOpenRouter();
  fakeUrl = await fake.start();
});
afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});

/** Schreibt zuerst das Ergebnis und fragt dann so oft über den Proxy, bis er stoppt: fertiger Arbeitsstand am Limit. */
class WriteThenChat implements TaskAdapter {
  readonly statuses: Array<ReturnType<NonNullable<TrialContext["limitStatus"]>>> = [];
  constructor(private readonly calls: number, private readonly content = "12\n") {}
  async run(ctx: TrialContext): Promise<AdapterOutcome> {
    await writeFile(join(ctx.workDir, "ergebnis.txt"), this.content);
    for (let i = 0; i < this.calls; i++) {
      const r = await fetch(`${ctx.proxyBaseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` },
        body: JSON.stringify({ ...MSG, max_tokens: ctx.maxOutputTokensPerRequest }),
      });
      if (r.status === 403) return { kind: "limit_stopped", reason: (await r.json()).error.code };
      if (!r.ok) return { kind: "infra_error", reason: `HTTP ${r.status}` };
      this.statuses.push(ctx.limitStatus?.() ?? null);
    }
    return { kind: "completed" };
  }
}

/** Liefert ein festes Ergebnis, nachdem das Artefakt geschrieben ist; ohne Modellaufruf. */
const fixed = (outcome: AdapterOutcome): TaskAdapter => ({
  async run(ctx) {
    await writeFile(join(ctx.workDir, "ergebnis.txt"), "12\n");
    return outcome;
  },
});

let graded: string[];
const fileGrader: Grader = {
  async grade({ workDir, task }) {
    graded.push(task.task_id);
    const text = await readFile(join(workDir, "ergebnis.txt"), "utf8").catch(() => "");
    const pass = text.trim() === "12";
    return { pass, detail: pass ? "ergebnis.txt stimmt" : "ergebnis.txt falsch", score: { total: pass ? 20 : 4, max_points: 20, pass_threshold: 16, open_criteria: [], unaccounted_points: 0, critical: [] } };
  },
};

async function options(over: Partial<ScreenOptions> = {}): Promise<ScreenOptions> {
  graded = [];
  const profile = parseProfile(await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8"));
  return {
    profile,
    suite: await loadSuite({ dir: SUITE_DIR, devMode: true }),
    suiteDir: SUITE_DIR,
    price: TEST_PRICE,
    fx: FX,
    apiKey: "sk-test-not-real",
    upstreamBaseUrl: fakeUrl,
    adapters: { pi: fixed({ kind: "completed" }), pi_container: fixed({ kind: "completed" }) },
    graders: { A2: fileGrader, A6: fileGrader },
    planned: { judge_eur: 0, setup_eur: 0 },
    outRoot: dir,
    runner: { version: "0.0.0", commit: "b".repeat(40) },
    reconcileSleep: async () => {},
    taskIds: ["A2"],
    ...over,
  };
}

describe("Abnahmetest 47: Einordnung der Abbruchgründe", () => {
  it("Aufgabenlimits sind Request-, Input-, Output- und Zeitlimit, Bauzeit und Stufe am Höchstwert", () => {
    for (const r of ["request_limit", "input_limit", "output_limit", "deadline", TIME_LIMIT_REASON, `${BUILD_TIME_REASON} (build_minutes 6)`, `${EMPTY_STAGE_REASON}: Stufe s3 endete am Höchstwert je Antwort`]) {
      expect(isTaskLimit(r), r).toBe(true);
    }
  });

  it("kein Aufgabenlimit: Outputrahmenbruch, Budgetstopp, Experimentstopp", () => {
    for (const r of [`${OUTPUT_OVERRUN_REASON}: Output 17000 von 16000 Token im Trial`, "budget_role", "budget_total", "experiment_halted", "Experiment gestoppt: Inputschätzung unterschritten"]) {
      expect(isTaskLimit(r), r).toBe(false);
    }
    expect(isTimeLimit("deadline")).toBe(true);
    expect(isTimeLimit(TIME_LIMIT_REASON)).toBe(true);
    expect(isTimeLimit("request_limit")).toBe(false);
  });
});

describe("Abnahmetest 47: Versuch am Aufgabenlimit wird bewertet und bleibt nicht bestanden", () => {
  it("Requestlimit: fertiger Arbeitsstand wird bewertet, Status bleibt Limit, Punkte stehen daneben", async () => {
    // A2 erlaubt 6 Requests; der Adapter will 7
    fake.enqueue(...Array.from({ length: 7 }, (_, i) => ({ kind: "json" as const, id: `g-${i}`, usage: usage(20, 5) })));
    const res = await runScreen(await options({ adapters: { pi: new WriteThenChat(7) } }));

    const t = res.trials[0]!;
    expect([t.status, t.reason]).toEqual(["limit_stopped", "request_limit"]);
    expect(graded).toEqual(["A2"]);
    // Der Arbeitsstand erfüllt die Bestehensregel; der Versuch zählt trotzdem nicht als bestanden
    expect(t.grade).toMatchObject({ pass: true, score: { total: 20, max_points: 20 } });
    // Gültig ausgeführt und bewertet: zählt zur Abdeckung, nicht zum Erfolg (Konzept 9: regulärer Fehlschlag)
    expect(res.coverage).toEqual({ planned: 1, started: 1, completed: 1, passed: 0 });
    expect(t.diagnostics).toMatchObject({ limit_reached: true });

    const report = JSON.parse(await readFile(join(res.out_dir, "report.json"), "utf8"));
    expect(report.status_counts).toMatchObject({ passed: 0, limit_stopped: 1 });
    expect(report.outcome).toMatchObject({ passed: 0, aborted: 1, attempted: 1, success_rate: 0 });
    expect(report.manifest).toMatchObject({ trial_limits: { disclosed: true, graded_at_limit: true }, execution_tasks: [] });

    // Bericht (R5): Vermerk „Limit erreicht“, Punkte daneben, kein Erfolg
    const summary = (await readFile(join(res.out_dir, "summary.csv"), "utf8")).trim().split("\n");
    const col = (name: string) => summary[1]!.split(",")[summary[0]!.split(",").indexOf(name)];
    expect([col("status"), col("aborted"), col("limit_reached"), col("evaluated"), col("score")]).toEqual(["limit_stopped", "true", "true", "true", "20"]);
    const md = await readFile(join(res.out_dir, "report.md"), "utf8");
    expect(md).toContain("Limit erreicht (request_limit");
    expect(md).toContain("Arbeitsstand bewertet, zählt nicht als bestanden");
    expect(md).toContain("| 20/20 |");
    expect(md).toContain("1 Limit erreicht (nicht bestanden), 0 abgebrochen");
    expect(md).toMatch(/\*\*Aufgabenlimits:\*\* .*Ein Versuch am Aufgabenlimit wird vollständig bewertet und zählt nicht als bestanden \(„Limit erreicht“\): 1 Versuch\(e\)/);
    expect(md).toContain("**Schutz der Prüfung:**");
    expect(md).toContain("keine Funde");
    expect(md).toContain("**Temperatur:** vom Runner nicht gesetzt");
    expect(md).toContain("abgeschlossen bewertet 1, bestanden 0");
    const pub = JSON.parse(await readFile(join(res.out_dir, "publication.json"), "utf8"));
    expect(pub).toMatchObject({ coverage_complete: true, validity: { quality: "final" } });
    expect(pub.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^1 Versuch\(e\) am Aufgabenlimit .*: bewertet, zählt nicht als bestanden$/)]));
  });

  it("Zeitlimit der Aufgabe: bewertet; ein falscher Arbeitsstand bekommt seine Punkte, nicht null", async () => {
    const res = await runScreen(await options({ adapters: { pi: { run: async (ctx) => { await writeFile(join(ctx.workDir, "ergebnis.txt"), "13\n"); return { kind: "limit_stopped", reason: TIME_LIMIT_REASON }; } } } }));
    const t = res.trials[0]!;
    expect([t.status, t.reason]).toEqual(["limit_stopped", TIME_LIMIT_REASON]);
    expect(t.grade).toMatchObject({ pass: false, score: { total: 4 } });
  });

  it("Graderfehler am Limit: Status bleibt Limit, der Grund nennt die fehlende Bewertung", async () => {
    const broken: Grader = { grade: async () => { throw new Error("Exit 1"); } };
    const res = await runScreen(await options({ adapters: { pi: fixed({ kind: "limit_stopped", reason: "input_limit" }) }, graders: { A2: broken } }));
    const t = res.trials[0]!;
    expect(t.status).toBe("limit_stopped");
    expect(t.reason).toBe("input_limit; Arbeitsstand nicht bewertet (Grader-Fehler: Exit 1)");
    expect(t.grade).toBeNull();
  });
});

describe("Abnahmetest 47: ohne Bewertung", () => {
  it.each([
    ["Budgetstopp der Rolle", "budget_role"],
    ["Budgetstopp gesamt", "budget_total"],
    ["Experimentstopp", "experiment_halted"],
    ["Outputrahmenbruch", `${OUTPUT_OVERRUN_REASON}: Output 17000 von 16000 Token im Trial`],
  ])("%s", async (_name, reason) => {
    const res = await runScreen(await options({ adapters: { pi: fixed({ kind: "limit_stopped", reason }) } }));
    expect(res.trials[0]).toMatchObject({ status: "limit_stopped", reason, grade: null });
    expect(graded).toEqual([]);
  });

  it("Infrastrukturfehler", async () => {
    const res = await runScreen(await options({ adapters: { pi: fixed({ kind: "infra_error", reason: "Container startet nicht" }) } }));
    expect(res.trials[0]).toMatchObject({ status: "infra_error", grade: null });
    expect(graded).toEqual([]);
  });

  it("Ende an der Frist des Experiments statt der Aufgabe (Konzept 9: Welle unvollständig)", async () => {
    let t = Date.parse("2026-10-21T10:00:00Z");
    // Beispielprofil: Screen-Frist 90 Minuten. A2 läuft zuerst und braucht 88 Minuten; A6 bleiben 2 Minuten statt seiner eigenen Frist.
    const first: TaskAdapter = { run: async (ctx) => { await writeFile(join(ctx.workDir, "ergebnis.txt"), "12\n"); t += 88 * 60_000; return { kind: "completed" }; } };
    const late: TaskAdapter = { run: async (ctx) => { await writeFile(join(ctx.workDir, "ergebnis.txt"), "12\n"); t += 3 * 60_000; return { kind: "limit_stopped", reason: TIME_LIMIT_REASON }; } };
    const res = await runScreen(await options({ now: () => t, taskIds: ["A2", "A6"], adapters: { pi: first, pi_container: late } }));
    expect(res.trials.map((x) => x.task_id)).toEqual(["A2", "A6"]);
    const a6 = res.trials[1]!;
    expect(a6.status).toBe("limit_stopped");
    expect(a6.reason).toBe(`${TIME_LIMIT_REASON} (Frist des Experiments, nicht der Aufgabe)`);
    expect(a6.grade).toBeNull();
    expect(graded).toEqual(["A2"]);
  });
});

describe("Vermerk des Adapters und laufender Stand", () => {
  it("ein Vermerk bei regulärem Ende steht vor der Begründung der Bewertung", async () => {
    const res = await runScreen(await options({ adapters: { pi: fixed({ kind: "completed", note: `${EMPTY_STAGE_REASON}: Stufe s2 lieferte eine leere Antwort` }) } }));
    expect(res.trials[0]).toMatchObject({ status: "passed", reason: `${EMPTY_STAGE_REASON}: Stufe s2 lieferte eine leere Antwort; ergebnis.txt stimmt` });
  });

  it("der Stand im Trialkontext stammt aus dem Kostenbuch (Abnahmetest 46)", async () => {
    fake.enqueue({ kind: "json", id: "g-1", usage: usage(20, 800) }, { kind: "json", id: "g-2", usage: usage(20, 800) });
    const pi = new WriteThenChat(2);
    let t = Date.parse("2026-10-21T10:00:00Z");
    const res = await runScreen(await options({ adapters: { pi }, now: () => (t += 10_000) }));
    expect(res.trials[0]!.status).toBe("passed");
    // A2: 6 Requests, 40 000 Input, 16 000 Output, 5 Minuten
    expect(pi.statuses[0]).toMatchObject({ requests: { used: 1, max: 6 }, input_tokens: { used: 20, max: 40_000 }, output_tokens: { used: 800, max: 16_000 } });
    expect(pi.statuses[1]).toMatchObject({ requests: { used: 2, max: 6 }, input_tokens: { used: 40, max: 40_000 }, output_tokens: { used: 1600, max: 16_000 } });
    expect(pi.statuses[1]!.time.total_ms).toBe(5 * 60_000);
    expect(pi.statuses[1]!.time.elapsed_ms).toBeGreaterThan(pi.statuses[0]!.time.elapsed_ms);
  });
});

// A7 (Konzept 4.1 A7 „Abgelaufene Bauzeit“): Bauphase durch einen Stellvertreter ersetzt, Ausführungsphase gezählt.

describe("Abnahmetest 47, A7: Bauphase am Limit", () => {
  const FIX = new URL("./fixtures/n8n-build/", import.meta.url).pathname;
  const BUILD: N8nBuild = {
    artifact: "workflow.json",
    allowlist: { path: "allowed-nodes.json", sha256: ZERO_SHA },
    validator_max_calls: 5,
    build_minutes: 6,
    run_minutes: 4,
    placeholders: { base_url: "__T01_SERVICES_BASE_URL__", credential: "t01-services" },
    fixture_server: { entrypoint: "fixture-server.mjs", cases: { path: "cases.json", sha256: ZERO_SHA } },
  };
  const task = (build: Partial<N8nBuild> = {}) => ({
    task_id: "A7", runtime: "pi_n8n" as const, area: "technical" as const, briefing: { path: "briefing.md", sha256: ZERO_SHA }, inputs: [],
    n8n_build: { ...BUILD, ...build }, limits: { max_minutes: 10, max_requests: 20, max_input_tokens: 120_000, max_output_tokens: 30_000 },
  });
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  async function run(pi: TaskAdapter, execution: AdapterOutcome, build: Partial<N8nBuild> = {}) {
    const { ctx, abort } = await trialContext(h, { trialId: `t-a7-${Math.random().toString(36).slice(2, 8)}`, suiteDir: FIX, task: task(build), maxRequests: 20 });
    let executed = 0;
    const adapter = new PiN8nAdapter({ catalog: async () => ({}), pi: () => pi, execution: { run: async () => (executed++, execution) } });
    return { outcome: await adapter.run(ctx), executed: () => executed, ctx, abort };
  }
  /** Bauphase, die bis zum Abbruch ihres Signals läuft (Pi arbeitet noch, wenn die Bauzeit endet). */
  const untilAborted: TaskAdapter = {
    run: (ctx) => new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve({ kind: "limit_stopped", reason: TIME_LIMIT_REASON }), { once: true })),
  };

  it("abgelaufene Bauzeit: der vorhandene Stand wird trotzdem ausgeführt, das Ergebnis bleibt der Limitabbruch", async () => {
    const r = await run(untilAborted, { kind: "completed" }, { build_minutes: 0.001 });
    expect(r.outcome).toEqual({ kind: "limit_stopped", reason: `${BUILD_TIME_REASON} (build_minutes 0.001)` });
    expect(r.executed()).toBe(1);
    expect(isTaskLimit((r.outcome as { reason: string }).reason)).toBe(true);
  });

  it.each(["request_limit", "input_limit", "output_limit"])("Aufgabenlimit des Proxys in der Bauphase (%s): ausgeführt, Grund bleibt", async (code) => {
    const r = await run({ run: async () => ({ kind: "limit_stopped", reason: code }) }, { kind: "completed" });
    expect(r.outcome).toEqual({ kind: "limit_stopped", reason: code });
    expect(r.executed()).toBe(1);
  });

  it("Budgetstopp und Infrastrukturfehler in der Bauphase: keine Ausführung", async () => {
    for (const outcome of [{ kind: "limit_stopped", reason: "budget_role" }, { kind: "infra_error", reason: "Umgebung: x" }] as AdapterOutcome[]) {
      const r = await run({ run: async () => outcome }, { kind: "completed" });
      expect(r.outcome).toEqual(outcome);
      expect(r.executed()).toBe(0);
    }
  });

  it("scheitert die Ausführung nach einem Limit an der Umgebung, zählt der Infrastrukturfehler", async () => {
    const r = await run({ run: async () => ({ kind: "limit_stopped", reason: "request_limit" }) }, { kind: "infra_error", reason: "Ausführung: Netz" });
    expect(r.outcome).toEqual({ kind: "infra_error", reason: "Ausführung: Netz" });
  });

  it("reguläres Ende: Ausführung wie bisher", async () => {
    const r = await run({ run: async () => ({ kind: "completed" }) }, { kind: "completed" });
    expect(r.outcome).toEqual({ kind: "completed" });
    expect(r.executed()).toBe(1);
  });

  it("die Standzeile der Bauphase zählt Bauzeit und Validierungen (Abnahmetest 46)", async () => {
    let seen: ReturnType<NonNullable<TrialContext["limitStatus"]>> = null;
    await run({ run: async (ctx) => { seen = ctx.limitStatus?.() ?? null; return { kind: "completed" }; } }, { kind: "completed" });
    expect(seen).toMatchObject({ requests: { used: 0, max: 20 }, time: { total_ms: 6 * 60_000, label: "Bauzeit" }, extra: ["Validierung 0 von 5"] });
  });
});

describe("grade-aborted gilt nur für Läufe bis v0.3.5", () => {
  it("erkennt Läufe, die Versuche am Limit selbst bewerten", () => {
    for (const v of ["0.4.0", "0.4.1", "0.10.0", "1.0.0"]) expect(gradesLimitsItself(v), v).toBe(true);
    for (const v of ["0.2.0", "0.3.5", "0.0.0", "unbekannt"]) expect(gradesLimitsItself(v), v).toBe(false);
  });
});
