/**
 * Schnittstelle zum Arbeitsbereich eines Trials. Pi-Tools (read, write, edit, bash) laufen
 * ausschließlich über diese Schnittstelle, nie direkt auf dem Host-Dateisystem.
 * Produktiv: DockerWorkspaceExecutor (docker exec in den Trial-Container). Tests: Fake.
 */
export interface WorkspaceExecutor {
  /** Arbeitsverzeichnis im Arbeitsbereich, z. B. `/work`. Pi löst relative Pfade dagegen auf. */
  readonly workDir: string;
  /**
   * Führt einen Shell-Befehl aus und streamt stdout/stderr.
   * Wirft `Error("aborted")` bei Abbruch und `Error("timeout:<s>")` bei Zeitüberschreitung (Pi-Konvention).
   */
  exec(command: string, opts: { cwd: string; onData: (data: Buffer) => void; signal?: AbortSignal; timeoutSec?: number }): Promise<{ exitCode: number | null }>;
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, content: string | Buffer): Promise<void>;
  /** Legt ein Verzeichnis rekursiv an. */
  mkdir(path: string): Promise<void>;
  /** Wirft, wenn der Pfad nicht lesbar (bzw. bei `write` nicht schreibbar) ist. */
  access(path: string, mode: "read" | "write"): Promise<void>;
}
