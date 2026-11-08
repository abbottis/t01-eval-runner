// DockerGraderRunner (B.3): Grader isoliert im Container ohne Netz; Durchstich A6 über runScreen bis passed/failed.
// Braucht Docker (npm run test:mac). Simulierter Provider, keine Kosten.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FxRate } from "../contracts/index.ts";
import { runScreen } from "../src/controller/screen.ts";
import { DockerGraderRunner } from "../src/grading/docker-runner.ts";
import { SuiteGrader } from "../src/grading/suite-grader.ts";
import { PI_IMAGES, PiAdapter } from "../src/pi/adapter.ts";
import { parseProfile } from "../src/profile/load.ts";
import { docker } from "../src/sandbox/docker.ts";
import { loadSuite } from "../src/suite/load.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";
import { TEST_PRICE } from "./fakes/harness.ts";

const SUITE = resolve(import.meta.dirname, "fixtures/suite-grader");
const FX = FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-10-21T08:00:00Z" });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-grader-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function noGraderContainers(): Promise<boolean> {
  return (await docker(["ps", "-aq", "--filter", "label=t01.role=grader"])).stdout.toString().trim() === "";
}

async function spec(entrypoint: string, timeoutMs = 60_000) {
  const artifactsDir = join(dir, "artifacts");
  const outDir = join(dir, "out");
  await mkdir(artifactsDir, { recursive: true });
  await mkdir(outDir, { recursive: true });
  return { entrypoint, taskId: "A6", suiteDir: SUITE, artifactsDir, outDir, timeoutMs };
}

describe("DockerGraderRunner", () => {
  it("führt einen TS-Grader ohne Netz aus; /suite und /artifacts sind schreibgeschützt, nicht-root", async () => {
    const s = await spec("graders/probe.ts");
    const res = await new DockerGraderRunner().run(s);
    expect(res).toMatchObject({ code: 0, timedOut: false });
    const grade = JSON.parse(await readFile(join(s.outDir, "grade.json"), "utf8"));
    expect(grade.criteria[0].evidence).toBe("netz=kein-netz suite=geschuetzt artifacts=geschuetzt uid=1000");
    expect(await noGraderContainers()).toBe(true);
  });

  it("beendet einen hängenden Grader beim Zeitlimit und entfernt den Container", async () => {
    const t0 = Date.now();
    const res = await new DockerGraderRunner().run(await spec("graders/haengt.ts", 3_000));
    expect(res).toMatchObject({ code: null, timedOut: true });
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(await noGraderContainers()).toBe(true);
  });

  it("schreibt Judge-Material als judge-input.json im Container ohne Netz (C.1)", async () => {
    const artifactsDir = join(dir, "artifacts");
    const outDir = join(dir, "out");
    await mkdir(artifactsDir, { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(join(artifactsDir, "artikel.md"), "Ein Artikel.\n");
    const res = await new DockerGraderRunner().run({
      entrypoint: "graders/a1-judge.ts", taskId: "A1", suiteDir: resolve(import.meta.dirname, "fixtures/suite-judge"), artifactsDir, outDir, timeoutMs: 60_000, outFile: "judge-input.json",
    });
    expect(res).toMatchObject({ code: 0, timedOut: false });
    expect(JSON.parse(await readFile(join(outDir, "judge-input.json"), "utf8"))).toEqual({ judge_input_version: 1, task_id: "A1", material: [{ label: "Artikel", text: "Ein Artikel.\n" }] });
    expect(await noGraderContainers()).toBe(true);
  });

  it("meldet einen fehlenden Eintrittspunkt als Exit ≠ 0 mit stderr", async () => {
    const res = await new DockerGraderRunner().run(await spec("graders/fehlt.ts"));
    expect(res.code).not.toBe(0);
    expect(res.stderrTail).toMatch(/Cannot find module|ERR_MODULE_NOT_FOUND/);
  });
});

describe("Durchstich A6 über runScreen: Pi im Container, versteckter Test im Grader-Container", () => {
  let fake: FakeOpenRouter;
  beforeEach(async () => {
    fake = new FakeOpenRouter();
    await fake.start();
  });
  afterEach(async () => {
    await fake.stop();
  });

  const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
  const call = (id: string, name: string, args: object) => ({ id, name, arguments: JSON.stringify(args) });

  async function screen() {
    const profile = parseProfile(await readFile(resolve(import.meta.dirname, "../config/candidate-example.yaml"), "utf8"));
    const suite = await loadSuite({ dir: SUITE, devMode: true });
    return runScreen({
      profile,
      suite,
      suiteDir: SUITE,
      price: TEST_PRICE,
      fx: FX,
      apiKey: "sk-test-not-real",
      upstreamBaseUrl: fake.baseUrl,
      adapters: { pi_container: new PiAdapter({ image: PI_IMAGES.pi_container }) },
      graders: { A6: new SuiteGrader({ runner: new DockerGraderRunner(), scoring: suite.manifest.scoring }) },
      planned: { judge_eur: 0, setup_eur: 0 },
      outRoot: dir,
      runner: { version: "0.0.0", commit: "b".repeat(40) },
      reconcileSleep: async () => {},
    });
  }

  it("Fehler behoben → versteckter Test grün → passed (20/20)", async () => {
    fake.enqueue(
      { kind: "stream", id: "g1", usage: usage(300, 20), toolCalls: [call("c1", "edit", { path: "inputs/repo/sum.js", edits: [{ oldText: "a - b", newText: "a + b" }] })] },
      { kind: "stream", id: "g2", usage: usage(350, 5), content: ["Behoben."] },
    );
    const res = await screen();
    expect(res.trials.map((t) => [t.task_id, t.status])).toEqual([["A6", "passed"]]);
    expect(res.trials[0]!.grade).toMatchObject({ pass: true, score: { total: 20 } });
    expect(await noGraderContainers()).toBe(true);
  });

  it("Fehler nicht behoben → versteckter Test rot → failed (0/20)", async () => {
    fake.enqueue({ kind: "stream", id: "g1", usage: usage(300, 20), content: ["Erledigt."] });
    const res = await screen();
    expect(res.trials.map((t) => [t.task_id, t.status])).toEqual([["A6", "failed"]]);
    expect(res.trials[0]!.grade).toMatchObject({ pass: false, score: { total: 0 } });
  });
});
