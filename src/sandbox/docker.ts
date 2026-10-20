import { spawn } from "node:child_process";

/** Schmaler Aufruf der docker-CLI (Docker Desktop, OrbStack oder Colima). Keine zusätzliche Abhängigkeit. */

export interface DockerResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

export interface DockerCallOptions {
  /** Daten für stdin (z. B. Dateiinhalt beim Schreiben). */
  input?: string | Buffer;
  /** Streamt stdout und stderr zusätzlich, statt nur zu sammeln. */
  onData?: (data: Buffer) => void;
  signal?: AbortSignal;
}

export function docker(args: string[], opts: DockerCallOptions = {}): Promise<DockerResult> {
  return new Promise((resolve, reject) => {
    // Leere Umgebung bis auf das Nötige: Host-Variablen (Schlüssel, Proxyvariablen) gelangen nicht in docker exec
    const child = spawn("docker", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/", ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) },
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      out.push(d);
      opts.onData?.(d);
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString("utf8");
      opts.onData?.(d);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out), stderr: err }));
    child.stdin.end(opts.input ?? "");
  });
}

/** Wie `docker`, wirft aber bei Exit-Code ≠ 0 mit stderr im Text. */
export async function dockerOk(args: string[], opts: DockerCallOptions = {}): Promise<string> {
  const r = await docker(args, opts);
  if (r.code !== 0) throw new Error(`docker ${args[0]} fehlgeschlagen (${r.code}): ${r.stderr.trim()}`);
  return r.stdout.toString("utf8").trim();
}
