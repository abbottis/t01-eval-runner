// Etappe B.3: Bewertung aus grade.json (Konzept 6) und Aufrufvertrag der deterministischen Grader.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type GradeFile, SuiteManifest, type TaskEntry } from "../contracts/index.ts";
import { scoreGrades } from "../src/grading/score.ts";
import { SuiteGrader } from "../src/grading/suite-grader.ts";
import { LocalGraderRunner } from "./fakes/local-grader-runner.ts";

const SCORING = { max_points: 20, pass_threshold: 16 };

/** grade.json mit zehn Kriterien; points: Punkte je Kriterium in Reihenfolge C1 … C10 */
function grade(points: Array<0 | 1 | 2 | null>, flags: GradeFile["critical_flags"] = []): GradeFile {
  return {
    grade_version: 1,
    task_id: "A2",
    criteria: points.map((p, i) => ({ id: `C${i + 1}`, points: p, method: "referenzwert", evidence: "" })),
    critical_flags: flags,
  };
}
const all = (p: 0 | 1 | 2) => Array.from({ length: 10 }, () => p);

describe("Bestehensregel (Konzept 6)", () => {
  it("besteht ab 16/20 ohne Rundung und fällt bei 15/20 durch", () => {
    expect(scoreGrades([grade([...all(2).slice(0, 6), 1, 1, 1, 1])], SCORING)).toMatchObject({ pass: true, total: 16 });
    expect(scoreGrades([grade([...all(2).slice(0, 5), 1, 1, 1, 1, 1])], SCORING)).toMatchObject({ pass: false, total: 15 });
  });

  it("deterministisch nachgewiesener kritischer Fehler verhindert Bestehen auch bei 20/20", () => {
    const s = scoreGrades([grade(all(2), [{ id: "falsche-kennzahl", triggered: true, evidence: "Umsatz 12 statt 21", source: "deterministic" }])], SCORING);
    expect(s).toMatchObject({ pass: false, total: 20, critical: [{ id: "falsche-kennzahl", source: "deterministic" }] });
  });

  it("gemeldeter, nicht nachgewiesener kritischer Fehler bleibt offen", () => {
    const s = scoreGrades([grade(all(2), [{ id: "erfundene-quelle", triggered: true, evidence: "", source: "judge" }])], SCORING);
    expect(s.pass).toBeNull();
  });

  it("nicht ausgelöste Flags zählen nicht", () => {
    expect(scoreGrades([grade(all(2), [{ id: "x", triggered: false, evidence: "", source: "deterministic" }])], SCORING).pass).toBe(true);
  });

  it("offene Kriterien lassen die Entscheidung offen, solange die Grenze erreichbar ist", () => {
    const open = scoreGrades([grade([2, 2, 2, 2, 2, 2, null, null, null, null])], SCORING);
    expect(open).toMatchObject({ pass: null, total: 12, open_criteria: ["C7", "C8", "C9", "C10"] });
    // 2 Punkte + höchstens 8 offene = 10 < 16: sicher nicht bestanden
    expect(scoreGrades([grade([1, 1, 0, 0, 0, 0, null, null, null, null])], SCORING).pass).toBe(false);
  });

  it("fehlende Kriterien zählen als offene Punkte", () => {
    const s = scoreGrades([{ ...grade([2, 2, 2, 2, 2, 2, 2, 2]) }], SCORING);
    expect(s).toMatchObject({ pass: null, unaccounted_points: 4 });
  });

  it("führt zwei Grader zusammen und lehnt doppelte Urteile ab", () => {
    const a = grade([2, 2, 2, 2, 2, null, null, null, null, null]);
    const b = grade([null, null, null, null, null, 2, 2, 2, 1, 1]);
    expect(scoreGrades([a, b], SCORING)).toMatchObject({ pass: true, total: 18, open_criteria: [] });
    expect(() => scoreGrades([a, grade(all(1))], SCORING)).toThrow(/C1 von mehreren Gradern/);
  });
});

describe("Suite-Vertrag: Grader und Bestehensregel", () => {
  const base = {
    manifest_version: 1, suite_id: "s", suite_version: "1", runner_api: 1, tested_runner_versions: ["0.0.0"],
    tasks: [{
      task_id: "A2", title: "t", area: "knowledge_work", runtime: "pi",
      briefing: { path: "b.md", sha256: "a".repeat(64) }, inputs: [], rubric: { path: "r.json", sha256: "a".repeat(64) },
      graders: [{ kind: "deterministic", entrypoint: "graders/a2.mjs", timeout_seconds: 60 }],
      limits: { max_minutes: 1, max_requests: 1, max_input_tokens: 1, max_output_tokens: 2 },
    }],
  };
  it("verlangt Bestehensregel und Zeitlimit für deterministische Grader", () => {
    expect(SuiteManifest.safeParse({ ...base, scoring: SCORING }).success).toBe(true);
    expect(SuiteManifest.safeParse(base).success).toBe(false);
    expect(SuiteManifest.safeParse({ ...base, scoring: { max_points: 20, pass_threshold: 21 } }).success).toBe(false);
    const noTimeout = structuredClone(base);
    delete (noTimeout.tasks[0]!.graders[0] as { timeout_seconds?: number }).timeout_seconds;
    expect(SuiteManifest.safeParse({ ...noTimeout, scoring: SCORING }).success).toBe(false);
  });
});

describe("SuiteGrader: Aufrufvertrag", () => {
  let dir: string;
  let suiteDir: string;
  let workDir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "t01-grader-"));
    suiteDir = join(dir, "suite");
    workDir = join(dir, "trials", "t1", "work");
    await mkdir(join(suiteDir, "graders"), { recursive: true });
    await mkdir(workDir, { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const task = (entrypoint: string, timeout = 30): TaskEntry => ({
    task_id: "A2", title: "t", area: "knowledge_work", runtime: "pi",
    briefing: { path: "b.md", sha256: "a".repeat(64) }, inputs: [], rubric: { path: "r.json", sha256: "a".repeat(64) },
    graders: [{ kind: "deterministic", entrypoint, timeout_seconds: timeout }, { kind: "judge", entrypoint: "graders/judge.mjs" }],
    limits: { max_minutes: 1, max_requests: 1, max_input_tokens: 1, max_output_tokens: 2 },
  });

  /** Grader nach Vertrag: liest Argumente, prüft ergebnis.txt, schreibt grade.json */
  const graderScript = (body: string) => `
import { readFileSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2); const arg = (k) => a[a.indexOf(k) + 1];
${body}`;
  const okGrader = graderScript(`
const text = (() => { try { return readFileSync(arg("--artifacts") + "/ergebnis.txt", "utf8").trim(); } catch { return ""; } })();
const p = text === "12" ? 2 : 0;
writeFileSync(arg("--out"), JSON.stringify({ grade_version: 1, task_id: arg("--task"),
  criteria: Array.from({ length: 10 }, (_, i) => ({ id: "C" + (i + 1), points: p, method: "referenzwert", evidence: text })),
  critical_flags: [{ id: "kein-ergebnis", triggered: text === "", evidence: "ergebnis.txt", source: "deterministic" }] }));`);

  it("ruft den Grader mit den Vertragsargumenten auf und bewertet am Endzustand", async () => {
    await writeFile(join(suiteDir, "graders/a2.mjs"), okGrader);
    await writeFile(join(workDir, "ergebnis.txt"), "12\n");
    const runner = new LocalGraderRunner();
    const res = await new SuiteGrader({ runner, scoring: SCORING }).grade({ task: task("graders/a2.mjs"), suiteDir, workDir });
    expect(res).toMatchObject({ pass: true, score: { total: 20, pass_threshold: 16 } });
    expect(res.criteria).toHaveLength(10);
    // nur der deterministische Grader läuft; der Judge folgt in Etappe C
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({ entrypoint: "graders/a2.mjs", taskId: "A2", artifactsDir: workDir, timeoutMs: 30_000 });
  });

  it("wertet einen nachgewiesenen kritischen Fehler als nicht bestanden", async () => {
    await writeFile(join(suiteDir, "graders/a2.mjs"), okGrader);
    const res = await new SuiteGrader({ runner: new LocalGraderRunner(), scoring: SCORING }).grade({ task: task("graders/a2.mjs"), suiteDir, workDir });
    expect(res.pass).toBe(false);
    expect(res.detail).toMatch(/kein-ergebnis/);
  });

  it.each([
    ["Exit ≠ 0", graderScript(`console.error("Referenz fehlt"); process.exit(3);`), /Exit 3: Referenz fehlt/],
    ["keine grade.json", graderScript(``), /grade.json fehlt/],
    ["ungültige grade.json", graderScript(`writeFileSync(arg("--out"), JSON.stringify({ grade_version: 1, task_id: "A2", criteria: [{ id: "C1", points: 3 }], critical_flags: [] }));`), /ungültig/],
    ["falsche Aufgabe", graderScript(`writeFileSync(arg("--out"), JSON.stringify({ grade_version: 1, task_id: "A6", criteria: [], critical_flags: [] }));`), /gehört zu A6/],
  ])("meldet einen Graderfehler: %s", async (_name, script, error) => {
    await writeFile(join(suiteDir, "graders/a2.mjs"), script);
    await expect(new SuiteGrader({ runner: new LocalGraderRunner(), scoring: SCORING }).grade({ task: task("graders/a2.mjs"), suiteDir, workDir })).rejects.toThrow(error);
  });

  it("bricht bei Zeitüberschreitung ab und kürzt das Limit auf die globale Deadline", async () => {
    await writeFile(join(suiteDir, "graders/a2.mjs"), graderScript(`setTimeout(() => {}, 60_000);`));
    const runner = new LocalGraderRunner();
    const t = 1_000_000;
    const grader = new SuiteGrader({ runner, scoring: SCORING, now: () => t });
    await expect(grader.grade({ task: task("graders/a2.mjs"), suiteDir, workDir, deadlineMs: t + 300 })).rejects.toThrow(/Zeitlimit/);
    expect(runner.calls[0]!.timeoutMs).toBe(300);
    await expect(grader.grade({ task: task("graders/a2.mjs"), suiteDir, workDir, deadlineMs: t })).rejects.toThrow(/globale Deadline/);
  });
});
