import { spawn } from "node:child_process";
import { join } from "node:path";
import { GRADER_ARTIFACTS_DIR, GRADER_OUT_DIR, GRADER_SUITE_DIR, graderArgs, type GraderRunner, type GraderRunResult, type GraderRunSpec } from "../../src/grading/suite-grader.ts";

/**
 * Nur für Tests ohne Docker: startet den Grader als lokalen Node-Prozess und bildet die Containerpfade
 * auf die Hostpfade ab. Keine Isolation; der echte Runner nutzt Docker ohne Netz.
 */
export class LocalGraderRunner implements GraderRunner {
  readonly calls: GraderRunSpec[] = [];

  run(spec: GraderRunSpec): Promise<GraderRunResult> {
    this.calls.push(spec);
    const map = (a: string) =>
      a.startsWith(GRADER_SUITE_DIR) ? join(spec.suiteDir, a.slice(GRADER_SUITE_DIR.length))
      : a.startsWith(GRADER_ARTIFACTS_DIR) ? join(spec.artifactsDir, a.slice(GRADER_ARTIFACTS_DIR.length))
      : a.startsWith(GRADER_OUT_DIR) ? join(spec.outDir, a.slice(GRADER_OUT_DIR.length))
      : a;
    return new Promise((resolve) => {
      const child = spawn(process.execPath, graderArgs(spec.entrypoint, spec.taskId, spec.outFile).map(map), { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      let timedOut = false;
      child.stderr.on("data", (c) => (stderr += c));
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, spec.timeoutMs);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: timedOut ? null : code, timedOut, stderrTail: stderr.slice(-2000) });
      });
    });
  }
}
