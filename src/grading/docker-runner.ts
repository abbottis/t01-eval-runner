import { randomBytes } from "node:crypto";
import type { GraderImageKind } from "../../contracts/index.ts";
import { docker } from "../sandbox/docker.ts";
import { GRADER_LIMITS, GRADER_VERSIONS_ENV, type GraderContainerLimits, type ResolvedGraderImage } from "../sandbox/grader-images.ts";
import { PI_NODE_IMAGE } from "../sandbox/images.ts";
import { SANDBOX_LABEL } from "../sandbox/trial-sandbox.ts";
import { GRADER_ARTIFACTS_DIR, GRADER_OUT_DIR, GRADER_SUITE_DIR, graderArgs, type GraderRunner, type GraderRunResult, type GraderRunSpec } from "./suite-grader.ts";

/**
 * Führt einen Suite-Grader in einem eigenen Container aus (Etappe B.3, Aufrufvertrag in suite-grader.ts).
 * Kein Netz (`--network none`), read-only rootfs, nicht-root, alle Capabilities entfernt, no-new-privileges,
 * Limits; beschreibbar nur /out und ein tmpfs /tmp. /suite und /artifacts sind schreibgeschützt.
 * Node 22.23 führt `.ts`-Eintrittspunkte mit entfernbarer Typsyntax ohne Flag aus (SPEC, Festlegungen).
 * Bei Zeitüberschreitung wird der Container hart beendet; entfernt wird er in jedem Fall.
 *
 * Image je Grader (C.4/R2): `node` (Standard, A6-Image) oder `browser` (lokal gebaut, siehe grader-images.ts).
 * Für `browser` gelten eigene Limits, und die installierten Versionen stehen als T01_GRADER_IMAGE_VERSIONS
 * in der Umgebung. Die Isolation ist für beide gleich.
 */

export interface DockerGraderRunnerOptions {
  /** Aufgelöste Images (resolveGraderImages); ohne Eintrag für node gilt das A6-Image. */
  images?: Partial<Record<GraderImageKind, ResolvedGraderImage>>;
  /** Abweichende Limits je Image (Tests). */
  limits?: Partial<Record<GraderImageKind, GraderContainerLimits>>;
  /** docker-Aufruf, austauschbar für Tests. */
  dockerFn?: typeof docker;
}

export class DockerGraderRunner implements GraderRunner {
  constructor(private readonly opts: DockerGraderRunnerOptions = {}) {}

  /** docker-run-Argumente für einen Graderaufruf; wirft, wenn ein benötigtes Image nicht aufgelöst ist. */
  args(spec: GraderRunSpec, name: string): string[] {
    const kind = spec.image ?? "node";
    const resolved = this.opts.images?.[kind];
    if (kind !== "node" && !resolved) throw new Error(`Grader-Image ${kind} nicht aufgelöst (Startprüfung fehlt)`);
    const image = resolved?.ref ?? PI_NODE_IMAGE;
    const l = this.opts.limits?.[kind] ?? GRADER_LIMITS[kind];
    return [
      "run", "--name", name, "--label", `${SANDBOX_LABEL}=1`, "--label", "t01.role=grader",
      "--network", "none",
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--user", "1000:1000",
      "--pids-limit", String(l.pids), "--memory", l.memory, "--cpus", l.cpus,
      "--tmpfs", `/tmp:rw,nosuid,nodev,size=${l.tmpSize}`,
      ...(l.shmSize ? ["--shm-size", l.shmSize] : []),
      // Nur Versionsangaben, nie Schlüssel; HOME zeigt auf das beschreibbare /tmp (Chromium-Profil, Caches)
      ...(resolved?.versions ? ["--env", `${GRADER_VERSIONS_ENV}=${JSON.stringify(resolved.versions)}`, "--env", "HOME=/tmp"] : []),
      "--mount", `type=bind,src=${spec.suiteDir},dst=${GRADER_SUITE_DIR},readonly`,
      "--mount", `type=bind,src=${spec.artifactsDir},dst=${GRADER_ARTIFACTS_DIR},readonly`,
      "--mount", `type=bind,src=${spec.outDir},dst=${GRADER_OUT_DIR}`,
      "--workdir", "/tmp",
      image,
      "node", ...graderArgs(spec.entrypoint, spec.taskId, spec.outFile),
    ];
  }

  async run(spec: GraderRunSpec): Promise<GraderRunResult> {
    const run = this.opts.dockerFn ?? docker;
    const name = `t01-grader-${spec.taskId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${randomBytes(3).toString("hex")}`;
    const args = this.args(spec, name);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void run(["rm", "-f", name]);
    }, spec.timeoutMs);
    try {
      const r = await run(args);
      return { code: timedOut ? null : r.code, timedOut, stderrTail: r.stderr.slice(-2000) };
    } finally {
      clearTimeout(timer);
      await run(["rm", "-f", name]);
    }
  }
}
