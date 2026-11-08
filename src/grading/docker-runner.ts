import { randomBytes } from "node:crypto";
import { docker } from "../sandbox/docker.ts";
import { PI_NODE_IMAGE } from "../sandbox/images.ts";
import { SANDBOX_LABEL } from "../sandbox/trial-sandbox.ts";
import { GRADER_ARTIFACTS_DIR, GRADER_OUT_DIR, GRADER_SUITE_DIR, graderArgs, type GraderRunner, type GraderRunResult, type GraderRunSpec } from "./suite-grader.ts";

/**
 * Führt einen deterministischen Grader in einem eigenen Container aus (Etappe B.3, Aufrufvertrag in suite-grader.ts).
 * Kein Netz (`--network none`), read-only rootfs, nicht-root, alle Capabilities entfernt, no-new-privileges,
 * Limits; beschreibbar nur /out und ein tmpfs /tmp. /suite und /artifacts sind schreibgeschützt.
 * Node 22.23 führt `.ts`-Eintrittspunkte mit entfernbarer Typsyntax ohne Flag aus (SPEC, Festlegungen).
 * Bei Zeitüberschreitung wird der Container hart beendet; entfernt wird er in jedem Fall.
 */

export interface DockerGraderRunnerOptions {
  /** Grader-Image, exakt gepinnt; Standard: dasselbe Node-22-Image wie A6. */
  image?: string;
  limits?: { memory: string; cpus: string; pids: number; tmpSize: string };
}

const DEFAULT_LIMITS = { memory: "1g", cpus: "1", pids: 256, tmpSize: "256m" };

export class DockerGraderRunner implements GraderRunner {
  constructor(private readonly opts: DockerGraderRunnerOptions = {}) {}

  async run(spec: GraderRunSpec): Promise<GraderRunResult> {
    const l = this.opts.limits ?? DEFAULT_LIMITS;
    const name = `t01-grader-${spec.taskId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${randomBytes(3).toString("hex")}`;
    const args = [
      "run", "--name", name, "--label", `${SANDBOX_LABEL}=1`, "--label", "t01.role=grader",
      "--network", "none",
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--user", "1000:1000",
      "--pids-limit", String(l.pids), "--memory", l.memory, "--cpus", l.cpus,
      "--tmpfs", `/tmp:rw,nosuid,nodev,size=${l.tmpSize}`,
      "--mount", `type=bind,src=${spec.suiteDir},dst=${GRADER_SUITE_DIR},readonly`,
      "--mount", `type=bind,src=${spec.artifactsDir},dst=${GRADER_ARTIFACTS_DIR},readonly`,
      "--mount", `type=bind,src=${spec.outDir},dst=${GRADER_OUT_DIR}`,
      "--workdir", "/tmp",
      this.opts.image ?? PI_NODE_IMAGE,
      "node", ...graderArgs(spec.entrypoint, spec.taskId, spec.outFile),
    ];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void docker(["rm", "-f", name]);
    }, spec.timeoutMs);
    try {
      const r = await docker(args);
      return { code: timedOut ? null : r.code, timedOut, stderrTail: r.stderr.slice(-2000) };
    } finally {
      clearTimeout(timer);
      await docker(["rm", "-f", name]);
    }
  }
}
