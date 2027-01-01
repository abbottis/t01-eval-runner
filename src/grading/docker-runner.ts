import { randomBytes } from "node:crypto";
import type { GraderImageKind } from "../../contracts/index.ts";
import { docker } from "../sandbox/docker.ts";
import { GRADER_LIMITS, GRADER_VERSIONS_ENV, type GraderContainerLimits, type ResolvedGraderImage } from "../sandbox/grader-images.ts";
import { PI_NODE_IMAGE } from "../sandbox/images.ts";
import { SANDBOX_LABEL } from "../sandbox/trial-sandbox.ts";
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
} from "./suite-grader.ts";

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
 *
 * Ausführungsschritt (v0.4.0, Konzept 6.4): gleiche Isolation und gleiche Limits, aber ohne /suite. Eingebunden
 * sind nur /work (Arbeitsordner, schreibgeschützt), /harness (Kopien der gelisteten Suite-Dateien, schreibgeschützt)
 * und /out (beschreibbar). Der Prüfer bekommt den Ordner mit den Beobachtungen danach schreibgeschützt als /observations.
 */

export interface DockerGraderRunnerOptions {
  /** Aufgelöste Images (resolveGraderImages); ohne Eintrag für node gilt das A6-Image. */
  images?: Partial<Record<GraderImageKind, ResolvedGraderImage>>;
  /** Abweichende Limits je Image (Tests). */
  limits?: Partial<Record<GraderImageKind, GraderContainerLimits>>;
  /** docker-Aufruf, austauschbar für Tests. */
  dockerFn?: typeof docker;
  /** Wartezeiten beim Zeitlimit (Tests): Nachlauf des docker-Clients und Höchstdauer des Entfernens. */
  timing?: { detachMs: number; removeTimeoutMs: number };
}

export class DockerGraderRunner implements GraderRunner {
  constructor(private readonly opts: DockerGraderRunnerOptions = {}) {}

  /** docker-run-Argumente für einen Graderaufruf; wirft, wenn ein benötigtes Image nicht aufgelöst ist. */
  args(spec: GraderRunSpec, name: string): string[] {
    const { image, common } = this.common(spec.image ?? "node", name, "grader");
    return [
      ...common,
      "--mount", `type=bind,src=${spec.suiteDir},dst=${GRADER_SUITE_DIR},readonly`,
      "--mount", `type=bind,src=${spec.artifactsDir},dst=${GRADER_ARTIFACTS_DIR},readonly`,
      "--mount", `type=bind,src=${spec.outDir},dst=${GRADER_OUT_DIR}`,
      ...(spec.observationsDir ? ["--mount", `type=bind,src=${spec.observationsDir},dst=${GRADER_OBSERVATIONS_DIR},readonly`] : []),
      "--workdir", "/tmp",
      image,
      "node", ...graderArgs(spec.entrypoint, spec.taskId, spec.outFile, spec.observationsDir !== undefined),
    ];
  }

  /** docker-run-Argumente für einen Ausführungsschritt (v0.4.0): wie der Grader isoliert, aber ohne /suite. */
  executionArgs(spec: ExecutionRunSpec, name: string): string[] {
    const { image, common } = this.common(spec.image ?? "node", name, "execution");
    return [
      ...common,
      "--mount", `type=bind,src=${spec.harnessDir},dst=${EXECUTION_HARNESS_DIR},readonly`,
      "--mount", `type=bind,src=${spec.artifactsDir},dst=${EXECUTION_WORK_DIR},readonly`,
      "--mount", `type=bind,src=${spec.outDir},dst=${EXECUTION_OUT_DIR}`,
      "--workdir", "/tmp",
      image,
      "node", ...executionArgs(spec.entrypoint, spec.taskId),
    ];
  }

  /** Gemeinsame Isolation für Grader und Ausführungsschritt: kein Netz, read-only, nicht-root, keine Capabilities, Limits. */
  private common(kind: GraderImageKind, name: string, role: "grader" | "execution"): { image: string; common: string[] } {
    const resolved = this.opts.images?.[kind];
    if (kind !== "node" && !resolved) throw new Error(`Grader-Image ${kind} nicht aufgelöst (Startprüfung fehlt)`);
    const l = this.opts.limits?.[kind] ?? GRADER_LIMITS[kind];
    return {
      image: resolved?.ref ?? PI_NODE_IMAGE,
      common: [
        "run", "--name", name, "--label", `${SANDBOX_LABEL}=1`, "--label", `t01.role=${role}`,
        "--network", "none",
        "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--user", "1000:1000",
        "--pids-limit", String(l.pids), "--memory", l.memory, "--cpus", l.cpus,
        "--tmpfs", `/tmp:rw,nosuid,nodev,size=${l.tmpSize}`,
        ...(l.shmSize ? ["--shm-size", l.shmSize] : []),
        // Nur Versionsangaben, nie Schlüssel; HOME zeigt auf das beschreibbare /tmp (Chromium-Profil, Caches)
        ...(resolved?.versions ? ["--env", `${GRADER_VERSIONS_ENV}=${JSON.stringify(resolved.versions)}`, "--env", "HOME=/tmp"] : []),
      ],
    };
  }

  run(spec: GraderRunSpec): Promise<GraderRunResult> {
    const name = `t01-grader-${spec.taskId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${randomBytes(3).toString("hex")}`;
    return this.runContainer(this.args(spec, name), name, spec.timeoutMs);
  }

  execute(spec: ExecutionRunSpec): Promise<GraderRunResult> {
    const name = `t01-exec-${spec.taskId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${randomBytes(3).toString("hex")}`;
    return this.runContainer(this.executionArgs(spec, name), name, spec.timeoutMs);
  }

  private async runContainer(args: string[], name: string, timeoutMs: number): Promise<GraderRunResult> {
    const run = this.opts.dockerFn ?? docker;
    let timedOut = false;
    let kill: Promise<unknown> | undefined;
    let detach: ReturnType<typeof setTimeout> | undefined;
    const client = new AbortController();
    const timer = setTimeout(() => {
      timedOut = true;
      // Container hart entfernen; hängt der docker-Client danach noch, wird er nach DETACH_MS beendet
      kill = run(["rm", "-f", name]).catch(() => {}).finally(() => {
        detach = setTimeout(() => client.abort(), this.opts.timing?.detachMs ?? DETACH_MS);
      });
    }, timeoutMs);
    try {
      const r = await run(args, { signal: client.signal }).catch((e: unknown) => {
        if (timedOut) return { code: null, stdout: Buffer.alloc(0), stderr: String(e) };
        throw e;
      });
      return { code: timedOut ? null : r.code, timedOut, stderrTail: r.stderr.slice(-2000) };
    } finally {
      clearTimeout(timer);
      // Erst das laufende Entfernen abwarten, dann erneut entfernen und prüfen, bis der Container weg ist
      await kill;
      clearTimeout(detach);
      await removeContainer(run, name, this.opts.timing?.removeTimeoutMs ?? REMOVE_TIMEOUT_MS);
    }
  }
}

/** Nach dem Entfernen beim Zeitlimit: so lange darf der docker-Client noch zum Beenden brauchen. */
const DETACH_MS = 10_000;
const REMOVE_TIMEOUT_MS = 15_000;

/**
 * Entfernt den Container und wartet, bis Docker ihn nicht mehr listet. Ein zweites `rm -f` während einer laufenden
 * Entfernung meldet „removal already in progress“ und kehrt zurück, bevor der Container weg ist (unter OrbStack
 * beobachtet, B.3-Zeitlimit-Test zeitweise rot).
 */
async function removeContainer(run: typeof docker, name: string, timeoutMs: number): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    await run(["rm", "-f", name]).catch(() => {});
    const r = await run(["ps", "-aq", "--filter", `name=^${name}$`]).catch(() => null);
    if (r && r.code === 0 && r.stdout.toString().trim() === "") return;
    if (Date.now() >= end) return;
    await new Promise((res) => setTimeout(res, 250));
  }
}
