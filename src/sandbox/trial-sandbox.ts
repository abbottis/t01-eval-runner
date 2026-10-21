import { randomBytes } from "node:crypto";
import { copyFile, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { docker, dockerOk } from "./docker.ts";
import type { WorkspaceExecutor } from "./executor.ts";
import { DEFAULT_WORK_IMAGE, FORWARDER_IMAGE } from "./images.ts";

/**
 * Isolierter Arbeitsbereich je Trial (Konzept 2.1, Abnahmetests 24 und 36).
 *
 *   Arbeitscontainer ──(internes Netz, kein Internet)──> Weiterleitung :8080 ──> host.docker.internal:<proxyPort>
 *
 * - Das interne Netz (`--internal`) hat keine Route nach außen. Erreichbar ist nur die Weiterleitung
 *   unter dem Namen `proxy`; sie leitet ausschließlich an den lokalen Proxy auf dem Host weiter.
 * - Gemountet wird nur das Trial-Verzeichnis (Kopien freigegebener Eingaben) unter `/work`.
 *   Kein Host-Dateisystem sonst, kein Docker-Socket, keine Umgebungsvariablen des Hosts.
 * - Nicht-root, read-only rootfs (beschreibbar nur `/work` und ein kleines tmpfs `/tmp`),
 *   alle Capabilities entfernt, no-new-privileges, Limits für Prozesse, Speicher und CPU.
 */

/** Label an allen selbst erzeugten Docker-Ressourcen; Aufräumen betrifft nur diese. */
export const SANDBOX_LABEL = "t01.sandbox";
/** Name der Weiterleitung im internen Netz und Port, unter dem sie lauscht. */
export const PROXY_ALIAS = "proxy";
export const FORWARDER_PORT = 8080;
export const WORK_DIR = "/work";

export interface SandboxLimits {
  /** Höchstzahl Prozesse im Arbeitscontainer. */
  pids: number;
  /** Speichergrenze, docker-Syntax, z. B. "1g". */
  memory: string;
  /** CPU-Anteil, z. B. "1". */
  cpus: string;
  /** Größe des beschreibbaren /tmp. */
  tmpSize: string;
}

export const DEFAULT_LIMITS: SandboxLimits = { pids: 256, memory: "1g", cpus: "1", tmpSize: "64m" };

export interface SandboxMount {
  /** Absoluter Host-Pfad. */
  src: string;
  dst: string;
  readonly: boolean;
}

export interface SandboxOptions {
  trialId: string;
  /** Host-Verzeichnis mit den Kopien der freigegebenen Eingaben; wird als /work gemountet (Pi-Weg). */
  trialDir?: string;
  /** Weitere Mounts (z. B. n8n: Quellen schreibgeschützt, Ausgabe beschreibbar). Nur Trial-eigene Verzeichnisse. */
  mounts?: SandboxMount[];
  /** Weitere tmpfs-Ziele mit Größe, z. B. { "/home/node/.n8n": "256m" }; Inhalt verschwindet mit dem Container. */
  tmpfs?: Record<string, string>;
  /** Zusätzliche Umgebungsvariablen (nie Schlüssel oder Tokens). */
  env?: Record<string, string>;
  /** Startbefehl statt `sleep`; der Container muss bis zum Abbau laufen. */
  entrypoint?: string;
  command?: string[];
  /** Nutzer im Container; Standard 1000:1000. */
  user?: string;
  /** Port des lokalen Proxys auf dem Host (ModelProxy). */
  proxyPort: number;
  /** Arbeitsimage, exakt gepinnt. Standard: DEFAULT_WORK_IMAGE. */
  image?: string;
  limits?: Partial<SandboxLimits>;
}

export class TrialSandbox {
  private destroying: Promise<void> | undefined;

  private constructor(
    readonly trialId: string,
    readonly networkName: string,
    readonly forwarderName: string,
    readonly workName: string,
    readonly executor: DockerWorkspaceExecutor,
  ) {}

  /** Basis-URL des Proxys aus Sicht des Arbeitscontainers. */
  get proxyBaseUrl(): string {
    return `http://${PROXY_ALIAS}:${FORWARDER_PORT}/v1`;
  }

  static async create(opts: SandboxOptions): Promise<TrialSandbox> {
    const mounts: SandboxMount[] = [...(opts.trialDir ? [{ src: opts.trialDir, dst: WORK_DIR, readonly: false }] : []), ...(opts.mounts ?? [])];
    for (const m of mounts) if (!isAbsolute(m.src)) throw new Error(`Mount-Quelle muss ein absoluter Pfad sein: ${m.src}`);
    const limits = { ...DEFAULT_LIMITS, ...opts.limits };
    const slug = `${opts.trialId.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 32)}-${randomBytes(3).toString("hex")}`;
    const net = `t01-${slug}-net`;
    const fwd = `t01-${slug}-fwd`;
    const work = `t01-${slug}-work`;
    const labels = ["--label", `${SANDBOX_LABEL}=1`, "--label", `t01.trial=${opts.trialId}`];
    const hardening = ["--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"];

    const sandbox = new TrialSandbox(opts.trialId, net, fwd, work, new DockerWorkspaceExecutor(work));
    try {
      await dockerOk(["network", "create", "--internal", ...labels, net]);
      // Weiterleitung: im Standardnetz (erreicht den Host) und im internen Netz (erreichbar für den Trial)
      await dockerOk([
        "run", "-d", "--name", fwd, ...labels, ...hardening,
        "--user", "65534:65534", "--pids-limit", "64", "--memory", "64m",
        "--add-host", "host.docker.internal:host-gateway",
        FORWARDER_IMAGE,
        `TCP-LISTEN:${FORWARDER_PORT},fork,reuseaddr`, `TCP:host.docker.internal:${opts.proxyPort}`,
      ]);
      await dockerOk(["network", "connect", "--alias", PROXY_ALIAS, net, fwd]);
      await dockerOk([
        "run", "-d", "--name", work, ...labels, ...hardening,
        "--network", net,
        "--user", opts.user ?? "1000:1000",
        "--pids-limit", String(limits.pids), "--memory", limits.memory, "--cpus", limits.cpus,
        "--tmpfs", `/tmp:rw,nosuid,nodev,size=${limits.tmpSize}`,
        ...Object.entries(opts.tmpfs ?? {}).flatMap(([dst, size]) => ["--tmpfs", `${dst}:rw,nosuid,nodev,size=${size},uid=1000,gid=1000`]),
        ...mounts.flatMap((m) => ["--mount", `type=bind,src=${m.src},dst=${m.dst}${m.readonly ? ",readonly" : ""}`]),
        ...(opts.trialDir ? ["--workdir", WORK_DIR] : []),
        "--env", `T01_PROXY_URL=http://${PROXY_ALIAS}:${FORWARDER_PORT}/v1`,
        ...Object.entries(opts.env ?? {}).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
        ...(opts.entrypoint ? ["--entrypoint", opts.entrypoint] : []),
        opts.image ?? DEFAULT_WORK_IMAGE,
        ...(opts.command ?? ["sleep", "2147483647"]),
      ]);
    } catch (e) {
      await sandbox.destroy();
      throw e;
    }
    return sandbox;
  }

  /**
   * Entfernt Container und Netz dieses Trials. Mehrfacher und gleichzeitiger Aufruf ist unschädlich:
   * alle Aufrufer warten auf denselben Abbau (z. B. Deadline-Abbruch und regulärer Abschluss).
   */
  destroy(): Promise<void> {
    this.destroying ??= (async () => {
      await docker(["rm", "-f", this.workName, this.forwarderName]);
      await docker(["network", "rm", this.networkName]);
    })();
    return this.destroying;
  }
}

/** Entfernt alle Container und Netze mit SANDBOX_LABEL (z. B. nach einem Absturz). Nichts anderes. */
export async function removeAllSandboxes(): Promise<void> {
  const containers = (await dockerOk(["ps", "-aq", "--filter", `label=${SANDBOX_LABEL}=1`])).split("\n").filter(Boolean);
  if (containers.length) await docker(["rm", "-f", ...containers]);
  const networks = (await dockerOk(["network", "ls", "-q", "--filter", `label=${SANDBOX_LABEL}=1`])).split("\n").filter(Boolean);
  if (networks.length) await docker(["network", "rm", ...networks]);
}

/**
 * Legt `<root>/<trialId>` an und kopiert die freigegebenen Eingaben hinein.
 * Ziele sind relative Pfade innerhalb des Trial-Verzeichnisses; `..` und absolute Ziele sind verboten.
 */
export async function prepareTrialDir(root: string, trialId: string, inputs: Array<{ from: string; to?: string }>): Promise<string> {
  if (!/^[A-Za-z0-9._-]+$/.test(trialId)) throw new Error(`Ungültige Trial-ID für ein Verzeichnis: ${trialId}`);
  const dir = join(await realpath(root), trialId);
  await mkdir(dir, { recursive: false });
  for (const input of inputs) {
    const to = normalize(input.to ?? basename(input.from));
    if (isAbsolute(to) || to.startsWith("..")) throw new Error(`Ziel außerhalb des Trial-Verzeichnisses: ${input.to}`);
    await mkdir(dirname(join(dir, to)), { recursive: true });
    await copyFile(input.from, join(dir, to));
  }
  return dir;
}

/** Führt Pi-Tools per `docker exec` im Arbeitscontainer aus. */
export class DockerWorkspaceExecutor implements WorkspaceExecutor {
  readonly workDir = WORK_DIR;
  private seq = 0;

  constructor(private readonly container: string) {}

  async exec(command: string, opts: { cwd: string; onData: (data: Buffer) => void; signal?: AbortSignal; timeoutSec?: number }): Promise<{ exitCode: number | null }> {
    // Der Prozess von docker exec ist bereits Gruppen- und Sitzungsleiter (gemessen: pid = pgrp = sid).
    // PID-Datei in /tmp: Abbruch und Timeout beenden die Gruppe im Container, nicht nur den docker-exec-Client.
    // Kein setsid: busybox-setsid forkt dann und die Ausgabe des Befehls ginge verloren.
    const pidFile = `/tmp/.t01-exec-${++this.seq}.pid`;
    const script = `echo $$ > ${pidFile}; exec sh -c "$1"`;
    let reason: "aborted" | "timeout" | null = null;
    const kill = (why: "aborted" | "timeout") => {
      reason ??= why;
      void docker(["exec", this.container, "sh", "-c", `kill -KILL -- -$(cat ${pidFile}) 2>/dev/null; kill -KILL $(cat ${pidFile}) 2>/dev/null; true`]);
    };
    const onAbort = () => kill("aborted");
    if (opts.signal?.aborted) throw new Error("aborted");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = opts.timeoutSec !== undefined ? setTimeout(() => kill("timeout"), opts.timeoutSec * 1000) : undefined;
    try {
      const r = await docker(["exec", "--workdir", opts.cwd, this.container, "sh", "-c", script, "t01", command], { onData: opts.onData });
      if (reason === "aborted") throw new Error("aborted");
      if (reason === "timeout") throw new Error(`timeout:${opts.timeoutSec}`);
      return { exitCode: r.code };
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  async readFile(path: string): Promise<Buffer> {
    const r = await docker(["exec", this.container, "cat", "--", path]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `Datei nicht lesbar: ${path}`);
    return r.stdout;
  }

  async writeFile(path: string, content: string | Buffer): Promise<void> {
    const r = await docker(["exec", "-i", this.container, "sh", "-c", 'cat > "$1"', "t01", path], { input: content });
    if (r.code !== 0) throw new Error(r.stderr.trim() || `Datei nicht schreibbar: ${path}`);
  }

  async mkdir(path: string): Promise<void> {
    const r = await docker(["exec", this.container, "mkdir", "-p", "--", path]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `Verzeichnis nicht anlegbar: ${path}`);
  }

  async access(path: string, mode: "read" | "write"): Promise<void> {
    const flag = mode === "write" ? "-w" : "-r";
    const r = await docker(["exec", this.container, "sh", "-c", `test -f "$1" && test ${flag} "$1"`, "t01", path]);
    if (r.code !== 0) throw new Error(`ENOENT: Datei nicht vorhanden oder nicht ${mode === "write" ? "schreibbar" : "lesbar"}: ${path}`);
  }
}
