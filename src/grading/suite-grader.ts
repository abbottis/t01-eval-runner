import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GradeFile, type GraderImageKind, JUDGE_INPUT_FILE, JudgeInput, type JudgePair, type Scoring, type TaskEntry } from "../../contracts/index.ts";
import type { Grader, GradeResult } from "../controller/screen.ts";
import { formatIssues } from "../util/zod-issues.ts";
import { aggregate } from "./aggregate.ts";
import { buildJudgeMessages, type JudgePanel, type JudgeVoteResult, runJudge } from "./judge.ts";
import { scoreGrades } from "./score.ts";

/**
 * Bewertung einer Aufgabe mit den deterministischen Gradern aus dem Suite-Manifest (Etappe B.3).
 *
 * Aufrufvertrag mit der Suite (Pfade im Graderprozess):
 *   node /suite/<entrypoint> --suite /suite --task <task_id> --artifacts /artifacts --out /out/grade.json
 * /suite und /artifacts sind schreibgeschützt, /out ist beschreibbar. Kein Netz, Zeitlimit je Grader.
 * Exit ≠ 0, Zeitüberschreitung oder ungültige grade.json sind Graderfehler: technische Ergebnisse
 * bleiben, die Bestehensentscheidung bleibt offen (Controller setzt pending_review).
 */

export const GRADER_SUITE_DIR = "/suite";
export const GRADER_ARTIFACTS_DIR = "/artifacts";
export const GRADER_OUT_DIR = "/out";
export const GRADE_FILE = "grade.json";

export interface GraderRunSpec {
  /** Eintrittspunkt relativ zur Suite (aus dem Manifest) */
  entrypoint: string;
  taskId: string;
  /** Hostpfade, die als /suite, /artifacts und /out eingebunden werden */
  suiteDir: string;
  artifactsDir: string;
  outDir: string;
  timeoutMs: number;
  /** Ausgabedatei unter /out; Standard grade.json, beim Judge-Grader judge-input.json */
  outFile?: string;
  /** Laufzeitimage aus dem Manifest (C.4/R2); Standard node */
  image?: GraderImageKind;
}

export interface GraderRunResult {
  /** null, wenn der Prozess nicht regulär endete (Zeitlimit, Signal) */
  code: number | null;
  timedOut: boolean;
  /** Letzte Zeilen der Fehlerausgabe, für den Bericht gekürzt */
  stderrTail: string;
}

/** Führt einen Graderprozess isoliert aus; auf dem Mac per Docker ohne Netz. */
export interface GraderRunner {
  run(spec: GraderRunSpec): Promise<GraderRunResult>;
}

/** argv des Graderprozesses nach dem Aufrufvertrag; der Runner stellt `node` davor. */
export function graderArgs(entrypoint: string, taskId: string, outFile = GRADE_FILE): string[] {
  return [
    `${GRADER_SUITE_DIR}/${entrypoint}`,
    "--suite", GRADER_SUITE_DIR,
    "--task", taskId,
    "--artifacts", GRADER_ARTIFACTS_DIR,
    "--out", `${GRADER_OUT_DIR}/${outFile}`,
  ];
}

/** Zeitlimit des Judge-Grader-Skripts, wenn das Manifest keines nennt. */
export const DEFAULT_JUDGE_PREP_TIMEOUT_SECONDS = 60;

export interface SuiteGraderOptions {
  runner: GraderRunner;
  scoring: Scoring;
  /** Judge-Paar aus dem Manifest; Pflicht für Aufgaben mit Judge-Kriterien */
  judges?: JudgePair;
  now?: () => number;
}

export class SuiteGrader implements Grader {
  constructor(private readonly opts: SuiteGraderOptions) {}

  async grade(input: { task: TaskEntry; suiteDir: string; workDir: string; deadlineMs?: number; trialId?: string; judges?: JudgePanel }): Promise<GradeResult> {
    const grades = await this.deterministicGrades(input);
    if (input.task.criteria) return this.judged(input, grades);
    // Aufgaben ohne Kriterienliste (Manifest vor Etappe C): bisherige Regel, offene Kriterien bleiben offen
    const s = scoreGrades(grades, this.opts.scoring);
    return {
      pass: s.pass,
      detail: s.detail,
      score: { total: s.total, max_points: s.max_points, pass_threshold: s.pass_threshold, open_criteria: s.open_criteria, unaccounted_points: s.unaccounted_points, critical: s.critical },
      criteria: s.criteria,
      critical_flags: s.critical_flags,
    };
  }

  /** Alle deterministischen Grader der Aufgabe nacheinander; Ausgaben unter <workDir>/../grade/<n>. */
  async deterministicGrades(input: { task: TaskEntry; suiteDir: string; workDir: string; deadlineMs?: number }): Promise<GradeFile[]> {
    const now = this.opts.now ?? Date.now;
    const grades: GradeFile[] = [];
    const deterministic = input.task.graders.filter((g) => g.kind === "deterministic");
    for (const [i, ref] of deterministic.entries()) {
      const left = input.deadlineMs === undefined ? Number.POSITIVE_INFINITY : input.deadlineMs - now();
      if (left <= 0) throw new Error("globale Deadline erreicht, Grader nicht gestartet");
      const outDir = join(dirname(input.workDir), "grade", String(i + 1));
      await mkdir(outDir, { recursive: true });
      const res = await this.opts.runner.run({
        entrypoint: ref.entrypoint,
        taskId: input.task.task_id,
        suiteDir: input.suiteDir,
        artifactsDir: input.workDir,
        outDir,
        timeoutMs: Math.min(ref.timeout_seconds! * 1000, left),
        image: ref.image ?? "node",
      });
      if (res.timedOut) throw new Error(`${ref.entrypoint}: Zeitlimit überschritten`);
      if (res.code !== 0) throw new Error(`${ref.entrypoint}: Exit ${res.code ?? "ohne Code"}${res.stderrTail ? `: ${res.stderrTail.slice(-300)}` : ""}`);
      grades.push(await readGradeFile(join(outDir, GRADE_FILE), input.task.task_id, ref.entrypoint));
    }
    return grades;
  }

  /** Kriterien mit Prüfart aus dem Manifest: technische aus grade.json, semantische von beiden Judges (Konzept 6.2). */
  private async judged(
    input: { task: TaskEntry; suiteDir: string; workDir: string; deadlineMs?: number; trialId?: string; judges?: JudgePanel },
    grades: GradeFile[],
  ): Promise<GradeResult> {
    const task = input.task;
    const criteria = task.criteria!;
    const semantic = criteria.filter((c) => c.check === "judge");
    let votes: JudgeVoteResult[] = [];
    let skipped: string | undefined;
    if (semantic.length) {
      // Steht das Ergebnis schon deterministisch fest, entstehen keine Judgekosten
      const pre = aggregate({ criteria, grades, votes: [], scoring: this.opts.scoring, judgesSkipped: "-" });
      if (pre.pass === false) skipped = `Ergebnis steht deterministisch fest (${pre.detail})`;
      else votes = await this.vote(input, semantic);
    }
    const s = aggregate({ criteria, grades, votes, scoring: this.opts.scoring, ...(skipped ? { judgesSkipped: skipped } : {}) });
    return {
      pass: s.pass,
      detail: s.detail,
      score: {
        total: s.total ?? s.technical_points,
        max_points: s.max_points,
        pass_threshold: s.pass_threshold,
        open_criteria: s.open_criteria,
        unaccounted_points: 0,
        critical: s.critical.map((c) => ({ id: c.id, source: c.source })),
      },
      criteria: grades.flatMap((g) => g.criteria).filter((c) => c.points !== null),
      critical_flags: grades.flatMap((g) => g.critical_flags),
      judging: {
        pair_id: this.opts.judges?.pair_id ?? null,
        pair_version: this.opts.judges?.pair_version ?? null,
        prompt_sha256: (this.opts.judges?.judges ?? []).map((j) => j.prompt.sha256),
        skipped: skipped ?? null,
        votes,
        result: s,
      },
    };
  }

  /** Material über das Judge-Grader-Skript, dann je Judge ein gebündelter Auftrag, nacheinander. */
  private async vote(input: { task: TaskEntry; suiteDir: string; workDir: string; deadlineMs?: number; trialId?: string; judges?: JudgePanel }, semantic: NonNullable<TaskEntry["criteria"]>): Promise<JudgeVoteResult[]> {
    const pair = this.opts.judges;
    const missing = (error: string): JudgeVoteResult[] =>
      (pair?.judges ?? []).map((j) => ({ judge_id: j.judge_id, model: j.model, status: "missing", attempts: 0, vote: null, error }));
    if (!pair) return [{ judge_id: "-", model: "-", status: "missing", attempts: 0, vote: null, error: "kein Judge-Paar im Manifest" }, { judge_id: "-", model: "-", status: "missing", attempts: 0, vote: null, error: "kein Judge-Paar im Manifest" }];
    if (!input.judges || !input.trialId) return missing("keine Judge-Anbindung in diesem Lauf");
    let judgeInput: JudgeInput;
    let rubric: string;
    try {
      judgeInput = await this.prepare(input);
      rubric = await readFile(join(input.suiteDir, input.task.rubric.path), "utf8");
    } catch (e) {
      return missing(`Judge-Material: ${(e as Error).message}`);
    }
    const votes: JudgeVoteResult[] = [];
    for (const judge of pair.judges) {
      const systemPrompt = await readFile(join(input.suiteDir, judge.prompt.path), "utf8");
      const messages = buildJudgeMessages({ systemPrompt, rubric, criteria: semantic, input: judgeInput });
      votes.push(await runJudge(input.judges, judge, { candidateTrialId: input.trialId, taskId: input.task.task_id }, messages, semantic));
    }
    return votes;
  }

  /** Judge-Material über das Judge-Grader-Skript der Suite (Container ohne Netz, kein Modellaufruf). */
  async prepare(input: { task: TaskEntry; suiteDir: string; workDir: string; deadlineMs?: number }): Promise<JudgeInput> {
    const now = this.opts.now ?? Date.now;
    const ref = input.task.graders.find((g) => g.kind === "judge")!;
    const left = input.deadlineMs === undefined ? Number.POSITIVE_INFINITY : input.deadlineMs - now();
    if (left <= 0) throw new Error("globale Deadline erreicht");
    const outDir = join(dirname(input.workDir), "grade", "judge");
    await mkdir(outDir, { recursive: true });
    const res = await this.opts.runner.run({
      entrypoint: ref.entrypoint,
      taskId: input.task.task_id,
      suiteDir: input.suiteDir,
      artifactsDir: input.workDir,
      outDir,
      timeoutMs: Math.min((ref.timeout_seconds ?? DEFAULT_JUDGE_PREP_TIMEOUT_SECONDS) * 1000, left),
      outFile: JUDGE_INPUT_FILE,
      image: ref.image ?? "node",
    });
    if (res.timedOut) throw new Error(`${ref.entrypoint}: Zeitlimit überschritten`);
    if (res.code !== 0) throw new Error(`${ref.entrypoint}: Exit ${res.code ?? "ohne Code"}${res.stderrTail ? `: ${res.stderrTail.slice(-300)}` : ""}`);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(outDir, JUDGE_INPUT_FILE), "utf8"));
    } catch (e) {
      throw new Error(`${JUDGE_INPUT_FILE} fehlt oder ist kein JSON (${(e as Error).message})`);
    }
    const parsed = JudgeInput.safeParse(raw);
    if (!parsed.success) throw new Error(`${JUDGE_INPUT_FILE} ungültig: ${formatIssues(JUDGE_INPUT_FILE, parsed.error).join("; ")}`);
    if (parsed.data.task_id !== input.task.task_id) throw new Error(`${JUDGE_INPUT_FILE} gehört zu ${parsed.data.task_id}`);
    return parsed.data;
  }
}

async function readGradeFile(path: string, taskId: string, entrypoint: string): Promise<GradeFile> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    throw new Error(`${entrypoint}: ${GRADE_FILE} fehlt oder ist kein JSON (${(e as Error).message})`);
  }
  const parsed = GradeFile.safeParse(raw);
  if (!parsed.success) throw new Error(`${entrypoint}: ${GRADE_FILE} ungültig: ${formatIssues(GRADE_FILE, parsed.error).join("; ")}`);
  if (parsed.data.task_id !== taskId) throw new Error(`${entrypoint}: ${GRADE_FILE} gehört zu ${parsed.data.task_id}, erwartet ${taskId}`);
  return parsed.data;
}
