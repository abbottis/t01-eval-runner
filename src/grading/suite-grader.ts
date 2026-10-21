import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GradeFile, type Scoring, type TaskEntry } from "../../contracts/index.ts";
import type { Grader, GradeResult } from "../controller/screen.ts";
import { formatIssues } from "../util/zod-issues.ts";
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
export function graderArgs(entrypoint: string, taskId: string): string[] {
  return [
    `${GRADER_SUITE_DIR}/${entrypoint}`,
    "--suite", GRADER_SUITE_DIR,
    "--task", taskId,
    "--artifacts", GRADER_ARTIFACTS_DIR,
    "--out", `${GRADER_OUT_DIR}/${GRADE_FILE}`,
  ];
}

export interface SuiteGraderOptions {
  runner: GraderRunner;
  scoring: Scoring;
  now?: () => number;
}

export class SuiteGrader implements Grader {
  constructor(private readonly opts: SuiteGraderOptions) {}

  async grade(input: { task: TaskEntry; suiteDir: string; workDir: string; deadlineMs?: number }): Promise<GradeResult> {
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
      });
      if (res.timedOut) throw new Error(`${ref.entrypoint}: Zeitlimit überschritten`);
      if (res.code !== 0) throw new Error(`${ref.entrypoint}: Exit ${res.code ?? "ohne Code"}${res.stderrTail ? `: ${res.stderrTail.slice(-300)}` : ""}`);
      grades.push(await readGradeFile(join(outDir, GRADE_FILE), input.task.task_id, ref.entrypoint));
    }
    // Judge-Grader folgen in Etappe C; ihre Kriterien bleiben bis dahin offen
    const s = scoreGrades(grades, this.opts.scoring);
    return {
      pass: s.pass,
      detail: s.detail,
      score: { total: s.total, max_points: s.max_points, pass_threshold: s.pass_threshold, open_criteria: s.open_criteria, unaccounted_points: s.unaccounted_points, critical: s.critical },
      criteria: s.criteria,
      critical_flags: s.critical_flags,
    };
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
