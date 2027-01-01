import { spawn } from "node:child_process";
import { join } from "node:path";
import {
  EXECUTION_HARNESS_DIR,
  EXECUTION_OUT_DIR,
  EXECUTION_WORK_DIR,
  executionArgs,
  type ExecutionRunSpec,
  GRADER_ARTIFACTS_DIR,
  GRADER_OBSERVATIONS_DIR,
  GRADER_OUT_DIR,
  GRADER_SUITE_DIR,
  graderArgs,
  type GraderRunner,
  type GraderRunResult,
  type GraderRunSpec,
} from "../../src/grading/suite-grader.ts";

/**
 * Nur für Tests ohne Docker: startet den Grader als lokalen Node-Prozess und bildet die Containerpfade
 * auf die Hostpfade ab. Keine Isolation; der echte Runner nutzt Docker ohne Netz.
 */
export class LocalGraderRunner implements GraderRunner {
  readonly calls: GraderRunSpec[] = [];
  readonly executions: ExecutionRunSpec[] = [];

  run(spec: GraderRunSpec): Promise<GraderRunResult> {
    this.calls.push(spec);
    const map = (a: string) =>
      a.startsWith(GRADER_SUITE_DIR) ? join(spec.suiteDir, a.slice(GRADER_SUITE_DIR.length))
      : a.startsWith(GRADER_ARTIFACTS_DIR) ? join(spec.artifactsDir, a.slice(GRADER_ARTIFACTS_DIR.length))
      : a.startsWith(GRADER_OBSERVATIONS_DIR) ? join(spec.observationsDir ?? "/nicht-eingebunden", a.slice(GRADER_OBSERVATIONS_DIR.length))
      : a.startsWith(GRADER_OUT_DIR) ? join(spec.outDir, a.slice(GRADER_OUT_DIR.length))
      : a;
    return this.spawn(graderArgs(spec.entrypoint, spec.taskId, spec.outFile, spec.observationsDir !== undefined).map(map), spec.timeoutMs);
  }

  /** Ausführungsschritt lokal: gleiche Pfadabbildung, ebenfalls ohne Isolation. */
  execute(spec: ExecutionRunSpec): Promise<GraderRunResult> {
    this.executions.push(spec);
    const map = (a: string) =>
      a.startsWith(EXECUTION_HARNESS_DIR) ? join(spec.harnessDir, a.slice(EXECUTION_HARNESS_DIR.length))
      : a.startsWith(EXECUTION_WORK_DIR) ? join(spec.artifactsDir, a.slice(EXECUTION_WORK_DIR.length))
      : a.startsWith(EXECUTION_OUT_DIR) ? join(spec.outDir, a.slice(EXECUTION_OUT_DIR.length))
      : a;
    return this.spawn(executionArgs(spec.entrypoint, spec.taskId).map(map), spec.timeoutMs);
  }

  private spawn(argv: string[], timeoutMs: number): Promise<GraderRunResult> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, argv, { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      let timedOut = false;
      child.stderr.on("data", (c) => (stderr += c));
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: timedOut ? null : code, timedOut, stderrTail: stderr.slice(-2000) });
      });
    });
  }
}
