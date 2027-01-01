// Abnahmetest 48 (Konzept v1.7, 6.4 und 12.3; Runner v0.4.0): Muss Code des Kandidaten zur Bewertung laufen,
// geschieht das in einem eigenen Schritt ohne Netz und ohne Suite. Sichtbar sind nur der Arbeitsordner und die im
// Manifest gelisteten Suite-Dateien; der Prüfer vergleicht danach die Beobachtungen.
// Simuliert ohne Docker: Geprüft werden der Manifestvertrag, die docker-Argumente und der Ablauf mit einem lokalen
// Prüferlauf. Die Isolation selbst prüft tests/grader-docker.mac.test.ts auf dem Mac.
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNNER_API_EXECUTION, RUNNER_API_MAJOR, RUNNER_API_SUPPORTED, SuiteManifest, type TaskEntry } from "../contracts/index.ts";
import { type EvalDeps, runEval } from "../src/cli/eval-run.ts";
import { ARTIFACT_GUARD_FILE, GuardedGraderRunner, guardSummary } from "../src/grading/artifact-guard.ts";
import { DockerGraderRunner } from "../src/grading/docker-runner.ts";
import {
  EXECUTION_STATUS_FILE,
  type ExecutionRunSpec,
  type ExecutionStatus,
  type GraderRunner,
  type GraderRunSpec,
  OBSERVATIONS_FILE,
  OBSERVATIONS_MAX_BYTES,
  SuiteGrader,
  executionArgs,
  graderArgs,
  tasksNeedingExecution,
} from "../src/grading/suite-grader.ts";
import { graderImageKinds } from "../src/sandbox/grader-images.ts";
import { loadSuite, SuiteContractError } from "../src/suite/load.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";
import { LocalGraderRunner } from "./fakes/local-grader-runner.ts";

const SUITE_MINI = resolve(import.meta.dirname, "fixtures/suite-mini");
const SCORING = { max_points: 20, pass_threshold: 16 };
const EXECUTION = { entrypoint: "graders/a6/execute.mjs", files: ["graders/a6/cases.json"], timeout_seconds: 30 };

let dir: string;
let suiteDir: string;
let workDir: string;

/** Programm der Suite für den Ausführungsschritt: führt den Kandidatencode aus und hält nur Beobachtungen fest. */
const HARNESS = `
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const work = arg("--work"), harness = arg("--harness"), out = arg("--out");
const cases = JSON.parse(readFileSync(join(harness, "graders/a6/cases.json"), "utf8"));
const mode = readFileSync(join(work, "mode.txt"), "utf8").trim();
const results = cases.map((c) => ({ id: c.id, got: c.a + c.b }));
const seen = { harness: readdirSync(join(harness, "graders/a6")).sort(), argv: process.argv.slice(2).filter((a) => a.startsWith("--")) };
if (mode === "haengt") await new Promise((r) => setTimeout(r, 60_000));
if (mode === "verweis") { const { symlinkSync } = await import("node:fs"); symlinkSync(arg("--work") + "/../geheim.json", out); process.exit(0); }
if (mode === "gross") { writeFileSync(out, "x".repeat(${OBSERVATIONS_MAX_BYTES} + 1)); process.exit(0); }
if (mode === "ordner") { const { mkdirSync } = await import("node:fs"); mkdirSync(out); process.exit(0); }
if (mode !== "schweigt") writeFileSync(out, JSON.stringify({ task: arg("--task"), results, seen }));
if (mode === "beifang") { writeFileSync(join(dirname(out), "execution.json"), '{"exit_code":0,"gefaelscht":true}'); writeFileSync(join(dirname(out), "mehr.txt"), "x"); }
if (mode === "fehler") { console.error("Kandidatencode wirft"); process.exit(7); }
`;

/** Prüfer der Suite: vergleicht die Beobachtungen mit Sollwerten, die nur er sieht. */
const GRADER = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const obsPath = arg("--observations");
const status = JSON.parse(readFileSync(join(dirname(obsPath), "execution.json"), "utf8"));
const expected = JSON.parse(readFileSync(join(arg("--suite"), "reference/a6/expected.json"), "utf8"));
const obs = existsSync(obsPath) ? JSON.parse(readFileSync(obsPath, "utf8")) : null;
const ok = obs !== null && status.exit_code === 0 && expected.every((e) => obs.results.find((r) => r.id === e.id)?.got === e.want);
writeFileSync(arg("--out"), JSON.stringify({
  grade_version: 1, task_id: arg("--task"),
  criteria: Array.from({ length: 10 }, (_, i) => ({ id: "C" + (i + 1), points: ok ? 2 : 0, method: "beobachtung", evidence: JSON.stringify({ status, seen: obs?.seen ?? null }) })),
  critical_flags: [],
}));
`;

async function task(over: Record<string, unknown> = {}, api = 2): Promise<TaskEntry> {
  const base = JSON.parse(await readFile(join(SUITE_MINI, "manifest.json"), "utf8"));
  const template = base.tasks.find((t: { task_id: string }) => t.task_id === "A6") ?? base.tasks[0];
  base.runner_api = api;
  base.tasks = [{ ...template, task_id: "A6", graders: [{ kind: "deterministic", entrypoint: "graders/a6/grade.mjs", timeout_seconds: 30, execution: EXECUTION, ...over }] }];
  return SuiteManifest.parse(base).tasks[0]!;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-acc48-"));
  suiteDir = join(dir, "suite");
  workDir = join(dir, "run", "trials", "t1", "work");
  await mkdir(join(suiteDir, "graders", "a6"), { recursive: true });
  await mkdir(join(suiteDir, "reference", "a6"), { recursive: true });
  await mkdir(workDir, { recursive: true });
  await writeFile(join(suiteDir, "graders", "a6", "execute.mjs"), HARNESS);
  await writeFile(join(suiteDir, "graders", "a6", "grade.mjs"), GRADER);
  await writeFile(join(suiteDir, "graders", "a6", "cases.json"), JSON.stringify([{ id: "k1", a: 1, b: 2 }, { id: "k2", a: 5, b: 5 }]));
  await writeFile(join(suiteDir, "reference", "a6", "expected.json"), JSON.stringify([{ id: "k1", want: 3 }, { id: "k2", want: 10 }]));
  await writeFile(join(workDir, "mode.txt"), "ok\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const stepDir = () => join(dir, "run", "trials", "t1", "grade", "1-execution");
const status = async (): Promise<ExecutionStatus> => JSON.parse(await readFile(join(stepDir(), "out", EXECUTION_STATUS_FILE), "utf8"));
const grade = async (runner: GraderRunner, over: Record<string, unknown> = {}) =>
  new SuiteGrader({ runner, scoring: SCORING }).deterministicGrades({ task: await task(over), suiteDir, workDir });

describe("Manifestvertrag: Ausführungsschritt (Schnittstelle 2)", () => {
  it("dieser Runner bietet Schnittstelle 1 und 2; der Ausführungsschritt gehört zu 2", () => {
    expect(RUNNER_API_MAJOR).toBe(2);
    expect(RUNNER_API_SUPPORTED).toEqual([1, 2]);
    expect(RUNNER_API_EXECUTION).toBe(2);
  });

  it("nimmt execution an einem deterministischen Prüfer an", async () => {
    const t = await task();
    expect(t.graders[0]!.execution).toEqual(EXECUTION);
    expect(tasksNeedingExecution([t])).toEqual(["A6"]);
  });

  it("lehnt execution ab, wenn die Suite nur Schnittstelle 1 verlangt: ein älterer Runner würde den Schritt still auslassen", async () => {
    await expect(task({}, 1)).rejects.toThrow(/execution verlangt runner_api 2/);
  });

  it("lehnt execution an einem Judge-Prüfer und doppelt gelistete Dateien ab", async () => {
    await expect(task({ kind: "judge" })).rejects.toThrow(/execution gilt nur für deterministische Grader/);
    await expect(task({ execution: { ...EXECUTION, files: ["graders/a6/cases.json", "graders/a6/cases.json"] } })).rejects.toThrow(/Datei doppelt gelistet/);
    await expect(task({ execution: { ...EXECUTION, files: [EXECUTION.entrypoint] } })).rejects.toThrow(/Datei doppelt gelistet/);
  });

  it("lehnt Pfade ab, die das Suitepaket verlassen", async () => {
    await expect(task({ execution: { ...EXECUTION, files: ["../reference/a6/expected.json"] } })).rejects.toThrow();
    await expect(task({ execution: { ...EXECUTION, entrypoint: "/etc/passwd" } })).rejects.toThrow();
  });

  it("das Image des Schritts zählt zu den Images, die vor dem Start aufgelöst werden", async () => {
    expect(graderImageKinds([await task()])).toEqual(["node"]);
    expect(graderImageKinds([await task({ execution: { ...EXECUTION, image: "browser" } })]).sort()).toEqual(["browser", "node"]);
    expect(graderImageKinds([await task({ image: "browser" })])).toEqual(["browser"]);
  });
});

describe("Suite laden: Schnittstelle und gelistete Dateien", () => {
  let loadDir: string;
  const edit = async (fn: (m: { runner_api: number; tasks: Array<{ graders: Array<Record<string, unknown>> }> }) => void) => {
    const path = join(loadDir, "manifest.json");
    const m = JSON.parse(await readFile(path, "utf8"));
    fn(m);
    await writeFile(path, JSON.stringify(m, null, 2));
  };
  beforeEach(async () => {
    loadDir = join(dir, "suite-load");
    await cp(SUITE_MINI, loadDir, { recursive: true });
    await mkdir(join(loadDir, "exec"), { recursive: true });
    await writeFile(join(loadDir, "exec", "run.mjs"), "// Platzhalter\n");
    await writeFile(join(loadDir, "exec", "cases.json"), "[]\n");
  });
  const withExecution = (files: string[], entrypoint = "exec/run.mjs") =>
    edit((m) => {
      m.runner_api = 2;
      const g = m.tasks[0]!.graders.find((x) => x.kind === "deterministic")!;
      g.execution = { entrypoint, files, timeout_seconds: 30 };
    });

  it("lädt eine Suite für Schnittstelle 2, mit und ohne Ausführungsschritt", async () => {
    await edit((m) => void (m.runner_api = 2));
    expect((await loadSuite({ dir: loadDir, devMode: true })).manifest.runner_api).toBe(2);
    await withExecution(["exec/cases.json"]);
    expect((await loadSuite({ dir: loadDir, devMode: true })).manifest.tasks[0]!.graders.some((g) => g.execution)).toBe(true);
  });

  it("stoppt, wenn die Suite eine Schnittstelle verlangt, die dieser Runner nicht bietet", async () => {
    await edit((m) => void (m.runner_api = 3));
    await expect(loadSuite({ dir: loadDir, devMode: true })).rejects.toThrow(/Runner-Schnittstelle 3, dieser Runner bietet 1 und 2/);
  });

  it("stoppt, wenn eine gelistete Datei fehlt oder keine reguläre Datei ist", async () => {
    await withExecution(["exec/fehlt.json"]);
    await expect(loadSuite({ dir: loadDir, devMode: true })).rejects.toThrow(SuiteContractError);
    await expect(loadSuite({ dir: loadDir, devMode: true })).rejects.toThrow(/Ausführungsschritt: Datei fehlt: exec\/fehlt\.json/);
    await symlink(join(loadDir, "manifest.json"), join(loadDir, "exec", "verweis.json"));
    await withExecution(["exec/verweis.json"]);
    await expect(loadSuite({ dir: loadDir, devMode: true })).rejects.toThrow(/Ausführungsschritt: keine reguläre Datei: exec\/verweis\.json/);
    await withExecution(["exec"], "exec/run.mjs");
    await expect(loadSuite({ dir: loadDir, devMode: true })).rejects.toThrow(/keine reguläre Datei: exec/);
  });
});

describe("Abnahmetest 48: docker-Aufruf des Ausführungsschritts", () => {
  const spec: ExecutionRunSpec = { entrypoint: EXECUTION.entrypoint, taskId: "A6", harnessDir: "/host/step/harness", artifactsDir: "/host/trial/work", outDir: "/host/step/out", stepDir: "/host/step", timeoutMs: 30_000 };
  const mounts = (args: string[]) => args.flatMap((a, i) => (a === "--mount" ? [args[i + 1]!] : []));

  it("kein Netz, keine Suite: eingebunden sind nur /harness, /work (beide schreibgeschützt) und /out", () => {
    const args = new DockerGraderRunner().executionArgs(spec, "t01-exec-a6-test");
    expect(args.slice(args.indexOf("--network"), args.indexOf("--network") + 2)).toEqual(["--network", "none"]);
    expect(mounts(args)).toEqual([
      "type=bind,src=/host/step/harness,dst=/harness,readonly",
      "type=bind,src=/host/trial/work,dst=/work,readonly",
      "type=bind,src=/host/step/out,dst=/out",
    ]);
    expect(args.join(" ")).not.toContain("/suite");
    expect(args.filter((a) => a === "-v" || a === "--volume" || a === "--volumes-from")).toEqual([]);
  });

  it("gleiche Härtung wie der Prüfer: schreibgeschützt, nicht root, ohne Capabilities, mit Limits", () => {
    const args = new DockerGraderRunner().executionArgs(spec, "n");
    for (const flag of ["--read-only", "--cap-drop", "--security-opt", "--pids-limit", "--memory", "--cpus"]) expect(args).toContain(flag);
    expect(args.slice(args.indexOf("--user"), args.indexOf("--user") + 2)).toEqual(["--user", "1000:1000"]);
    expect(args).toContain("t01.role=execution");
    expect(args.filter((a) => a === "--privileged" || a === "--env-file")).toEqual([]);
  });

  it("Aufruf nach Vertrag: Programm unter /harness, Arbeitsordner, Beobachtungsdatei", () => {
    const args = new DockerGraderRunner().executionArgs(spec, "n");
    expect(args.slice(args.lastIndexOf("node"))).toEqual(["node", "/harness/graders/a6/execute.mjs", "--task", "A6", "--work", "/work", "--harness", "/harness", "--out", "/out/observations.json"]);
    expect(executionArgs("x.mjs", "A6")).not.toContain("--suite");
  });

  it("der Prüfer bekommt die Beobachtungen schreibgeschützt und nur dann das zusätzliche Argument", () => {
    const g: GraderRunSpec = { entrypoint: "graders/a6/grade.mjs", taskId: "A6", suiteDir: "/host/suite", artifactsDir: "/host/trial/work", outDir: "/host/trial/grade/1", timeoutMs: 1000 };
    const without = new DockerGraderRunner().args(g, "n");
    expect(mounts(without)).toHaveLength(3);
    expect(without).not.toContain("--observations");
    const withObs = new DockerGraderRunner().args({ ...g, observationsDir: "/host/step/out" }, "n");
    expect(mounts(withObs)).toContain("type=bind,src=/host/step/out,dst=/observations,readonly");
    expect(withObs.slice(-2)).toEqual(["--observations", "/observations/observations.json"]);
    expect(graderArgs("e.mjs", "A6")).toEqual(["/suite/e.mjs", "--suite", "/suite", "--task", "A6", "--artifacts", "/artifacts", "--out", "/out/grade.json"]);
  });
});

describe("Abnahmetest 48: Ablauf Ausführungsschritt, dann Prüfer", () => {
  it("der Schritt sieht nur die gelisteten Dateien; der Prüfer vergleicht die Beobachtungen mit den Sollwerten", async () => {
    const runner = new LocalGraderRunner();
    const [g] = await grade(runner);
    expect(g!.criteria.every((c) => c.points === 2)).toBe(true);
    // Kopie für den Schritt: genau Programm und gelistete Datei, weder Prüfer noch Sollwerte
    const harness = runner.executions[0]!.harnessDir;
    expect(await readdir(harness, { recursive: true })).toEqual(expect.arrayContaining(["graders/a6/cases.json", "graders/a6/execute.mjs"]));
    expect((await readdir(join(harness, "graders", "a6"))).sort()).toEqual(["cases.json", "execute.mjs"]);
    expect(existsSync(join(harness, "reference"))).toBe(false);
    const evidence = JSON.parse(g!.criteria[0]!.evidence);
    expect(evidence.seen).toEqual({ harness: ["cases.json", "execute.mjs"], argv: ["--task", "--work", "--harness", "--out"] });
    expect(runner.executions[0]).toMatchObject({ entrypoint: EXECUTION.entrypoint, taskId: "A6", artifactsDir: workDir, timeoutMs: 30_000, image: "node" });
    expect(runner.calls[0]!.observationsDir).toBe(join(stepDir(), "out"));
    expect(await status()).toMatchObject({ schema: "execution-status.v1", task_id: "A6", exit_code: 0, timed_out: false, observations: { present: true, problem: null }, removed_extra: 0 });
  });

  it("Prüfer ohne execution laufen wie bisher: kein Schritt, kein zusätzliches Argument", async () => {
    const runner = new LocalGraderRunner();
    await writeFile(join(suiteDir, "graders", "a6", "grade.mjs"), GRADER.replace('const obsPath = arg("--observations");', 'if (process.argv.includes("--observations")) process.exit(9); const obsPath = "/nicht/da/x";').replace("const status = JSON.parse(readFileSync(join(dirname(obsPath), \"execution.json\"), \"utf8\"));", "const status = { exit_code: 0 };"));
    const base = await task();
    const plain = { ...base, graders: [{ kind: "deterministic" as const, entrypoint: "graders/a6/grade.mjs", timeout_seconds: 30 }] };
    const [g] = await new SuiteGrader({ runner, scoring: SCORING }).deterministicGrades({ task: plain, suiteDir, workDir });
    expect(g!.criteria[0]!.points).toBe(0);
    expect(runner.executions).toEqual([]);
    expect(runner.calls[0]!.observationsDir).toBeUndefined();
    expect(existsSync(stepDir())).toBe(false);
  });

  it("Fehler im Schritt: der Prüfer läuft trotzdem und sieht Exit-Code und Fehlerausgabe", async () => {
    await writeFile(join(workDir, "mode.txt"), "fehler");
    const [g] = await grade(new LocalGraderRunner());
    expect(g!.criteria.every((c) => c.points === 0)).toBe(true);
    expect(await status()).toMatchObject({ exit_code: 7, timed_out: false, observations: { present: true } });
    expect((await status()).stderr_tail).toContain("Kandidatencode wirft");
  });

  it("Zeitlimit im Schritt: der Prüfer läuft trotzdem, Beobachtungen fehlen", async () => {
    await writeFile(join(workDir, "mode.txt"), "haengt");
    const [g] = await grade(new LocalGraderRunner(), { execution: { ...EXECUTION, timeout_seconds: 1 } });
    expect(g!.criteria.every((c) => c.points === 0)).toBe(true);
    expect(await status()).toMatchObject({ exit_code: null, timed_out: true, observations: { present: false, problem: "Datei fehlt" } });
  });

  it("schreibt der Schritt nichts, fehlt die Beobachtungsdatei und der Prüfer entscheidet", async () => {
    await writeFile(join(workDir, "mode.txt"), "schweigt");
    const [g] = await grade(new LocalGraderRunner());
    expect(g!.criteria[0]!.points).toBe(0);
    expect(await status()).toMatchObject({ exit_code: 0, observations: { present: false, bytes: null, problem: "Datei fehlt" } });
  });

  it("Verweis statt Beobachtungsdatei: wird entfernt, das Ziel bleibt unberührt und erreicht den Prüfer nicht", async () => {
    await writeFile(join(workDir, "mode.txt"), "verweis");
    await writeFile(join(dir, "run", "trials", "t1", "geheim.json"), JSON.stringify({ results: [{ id: "k1", got: 3 }, { id: "k2", got: 10 }] }));
    const [g] = await grade(new LocalGraderRunner());
    expect(g!.criteria.every((c) => c.points === 0)).toBe(true);
    expect(await status()).toMatchObject({ observations: { present: false, problem: "keine reguläre Datei" } });
    expect(existsSync(join(stepDir(), "out", OBSERVATIONS_FILE))).toBe(false);
    expect(existsSync(join(dir, "run", "trials", "t1", "geheim.json"))).toBe(true);
  });

  it("Ordner statt Datei und zu große Datei: entfernt und im Status benannt", async () => {
    await writeFile(join(workDir, "mode.txt"), "ordner");
    await grade(new LocalGraderRunner());
    expect(await status()).toMatchObject({ observations: { present: false, problem: "keine reguläre Datei" } });
    await writeFile(join(workDir, "mode.txt"), "gross");
    await grade(new LocalGraderRunner());
    expect(await status()).toMatchObject({ observations: { present: false, bytes: OBSERVATIONS_MAX_BYTES + 1, problem: `größer als ${OBSERVATIONS_MAX_BYTES} Bytes` } });
    expect(await readdir(join(stepDir(), "out"))).toEqual([EXECUTION_STATUS_FILE]);
  });

  it("eine vom Kandidatencode abgelegte Statusdatei und weitere Dateien werden entfernt; der Status stammt vom Runner", async () => {
    await writeFile(join(workDir, "mode.txt"), "beifang");
    const [g] = await grade(new LocalGraderRunner());
    expect(g!.criteria.every((c) => c.points === 2)).toBe(true);
    const s = await status();
    expect(s).toMatchObject({ schema: "execution-status.v1", exit_code: 0, removed_extra: 2 });
    expect(s).not.toHaveProperty("gefaelscht");
    expect((await readdir(join(stepDir(), "out"))).sort()).toEqual([EXECUTION_STATUS_FILE, OBSERVATIONS_FILE]);
  });

  it("ein zweiter Durchgang beginnt frisch: alte Beobachtungen gelten nicht weiter", async () => {
    await grade(new LocalGraderRunner());
    await writeFile(join(workDir, "mode.txt"), "schweigt");
    const [g] = await grade(new LocalGraderRunner());
    expect(g!.criteria[0]!.points).toBe(0);
    expect((await status()).observations.present).toBe(false);
  });

  it("kürzt das Zeitlimit des Schritts auf die verbleibende Zeit und startet ihn nach der Deadline nicht", async () => {
    const runner = new LocalGraderRunner();
    let t = 1_000_000;
    const grader = new SuiteGrader({ runner, scoring: SCORING, now: () => t });
    await grader.deterministicGrades({ task: await task(), suiteDir, workDir, deadlineMs: t + 5_000 });
    expect(runner.executions[0]!.timeoutMs).toBe(5_000);
    t += 10_000;
    await expect(grader.deterministicGrades({ task: await task(), suiteDir, workDir, deadlineMs: t - 1 })).rejects.toThrow(/globale Deadline erreicht/);
    expect(runner.executions).toHaveLength(1);
  });

  it("kann der Prüferlauf keinen Ausführungsschritt, wird nicht ohne Beobachtungen bewertet", async () => {
    const calls: GraderRunSpec[] = [];
    const old: GraderRunner = { run: async (s) => (calls.push(s), { code: 0, timedOut: false, stderrTail: "" }) };
    await expect(grade(old)).rejects.toThrow(/Ausführungsschritt verlangt, aber dieser Prüferlauf unterstützt ihn nicht/);
    expect(calls).toEqual([]);
  });
});

describe("Schutz des Arbeitsordners gilt auch vor dem Ausführungsschritt", () => {
  it("entfernt Verweise nach außen, bevor Kandidatencode läuft, und protokolliert im Ordner des Schritts", async () => {
    await symlink("/suite/reference/a6/expected.json", join(workDir, "expected.json"));
    const inner = new LocalGraderRunner();
    const warnings: string[] = [];
    const [g] = await grade(new GuardedGraderRunner(inner, { warn: (s) => warnings.push(s) }));
    expect(g!.criteria.every((c) => c.points === 2)).toBe(true);
    expect(() => lstatSync(join(workDir, "expected.json"))).toThrow();
    const log = JSON.parse(await readFile(join(stepDir(), ARTIFACT_GUARD_FILE), "utf8"));
    expect(log.findings).toEqual([{ path: "expected.json", kind: "symlink_absolute", target: "/suite/reference/a6/expected.json", removed: true }]);
    // nicht im Ordner, den der Kandidatencode beschreiben durfte
    expect(existsSync(join(stepDir(), "out", ARTIFACT_GUARD_FILE))).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(await guardSummary(join(dir, "run", "trials", "t1", "grade"))).toEqual({ removed: 1, left: 0 });
  });

  it("reicht nicht still durch, wenn der innere Prüferlauf keinen Ausführungsschritt kann", async () => {
    const guarded = new GuardedGraderRunner({ run: async () => ({ code: 0, timedOut: false, stderrTail: "" }) });
    await expect(guarded.execute({ entrypoint: "x.mjs", taskId: "A6", harnessDir: dir, artifactsDir: workDir, outDir: dir, stepDir: dir, timeoutMs: 1000 })).rejects.toThrow(/unterstützt ihn nicht/);
  });
});

describe("Start: Suite verlangt einen Ausführungsschritt, den der Prüferlauf nicht kann", () => {
  it("kein Kandidatenaufruf, Meldung nennt die Aufgabe", async () => {
    const fake = new FakeOpenRouter();
    const baseUrl = await fake.start();
    try {
      const MODEL = "author/model-a";
      fake.models = [{ id: MODEL, context_length: 200_000, pricing: { prompt: "0.0000001", completion: "0.0000004" } }];
      const evalSuite = join(dir, "suite-eval");
      await cp(SUITE_MINI, evalSuite, { recursive: true });
      await mkdir(join(evalSuite, "exec"), { recursive: true });
      await writeFile(join(evalSuite, "exec", "run.mjs"), "// Platzhalter\n");
      const path = join(evalSuite, "manifest.json");
      const m = JSON.parse(await readFile(path, "utf8"));
      m.runner_api = 2;
      const target = m.tasks.find((t: { task_id: string }) => t.task_id === "A6");
      target.graders.find((g: { kind: string }) => g.kind === "deterministic").execution = { entrypoint: "exec/run.mjs", files: [], timeout_seconds: 30 };
      await writeFile(path, JSON.stringify(m, null, 2));
      const profilesDir = join(dir, "profiles");
      await mkdir(profilesDir, { recursive: true });
      const example = await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8");
      await writeFile(join(profilesDir, "test-kandidat.yaml"), example.replace("profile_id: candidate-example", "profile_id: test-kandidat").replace("https://openrouter.ai/api/v1", baseUrl).replace("author/model-version", MODEL));
      const errs: string[] = [];
      const ran: string[] = [];
      const adapter = { run: async (ctx: { task: { task_id: string } }) => (ran.push(ctx.task.task_id), { kind: "completed" as const }) };
      const deps: EvalDeps = {
        adapters: { n8n: adapter, pi: adapter, pi_container: adapter, pi_n8n: adapter },
        resolveImages: async (kinds) => Object.fromEntries(kinds.map((k) => [k, { kind: k, ref: `test-${k}`, image_id: null }])),
        graderRunner: () => ({ run: async () => ({ code: 0, timedOut: false, stderrTail: "" }) }),
        runner: { version: "0.0.0", commit: "c".repeat(40) },
        env: { OPENROUTER_API_KEY: "sk-test-not-real" },
        log: () => {},
        err: (s) => errs.push(s),
      };
      const argv = ["--profile", "test-kandidat", "--profiles-dir", profilesDir, "--suite", evalSuite, "--dev", "--fx-eur-per-usd", "0.9", "--fx-source", "Test", "--out", join(dir, "runs")];
      expect(await runEval(argv, deps)).toBe(3);
      expect(errs.join("\n")).toContain("nicht gestartet: Ausführungsschritt verlangt (A6), aber der Prüferlauf unterstützt ihn nicht");
      expect(ran).toEqual([]);
      expect(fake.requests.filter((r) => r.path?.includes("chat/completions"))).toEqual([]);
      // Ohne die Aufgabe mit Ausführungsschritt startet derselbe Prüferlauf
      expect(await runEval([...argv, "--task", "A2"], deps)).not.toBe(3);
    } finally {
      await fake.stop();
    }
  });
});
