import { posix } from "node:path";
import type { WorkspaceExecutor } from "../../src/sandbox/executor.ts";

/**
 * Arbeitsbereich im Speicher für Softwaretests ohne Docker. Dateien liegen in einer Map,
 * Shell-Befehle beantwortet ein Testskript. Jeder Aufruf wird protokolliert.
 */
export class FakeExecutor implements WorkspaceExecutor {
  readonly workDir = "/work";
  readonly files = new Map<string, Buffer>();
  readonly calls: Array<{ op: string; arg: string; cwd?: string }> = [];

  constructor(private readonly onExec: (command: string) => { output: string; exitCode: number } = () => ({ output: "", exitCode: 0 })) {}

  private abs(p: string): string {
    return posix.resolve(this.workDir, p);
  }

  async exec(command: string, opts: { cwd: string; onData: (data: Buffer) => void }): Promise<{ exitCode: number | null }> {
    this.calls.push({ op: "exec", arg: command, cwd: opts.cwd });
    const r = this.onExec(command);
    opts.onData(Buffer.from(r.output));
    return { exitCode: r.exitCode };
  }

  async readFile(path: string): Promise<Buffer> {
    this.calls.push({ op: "readFile", arg: path });
    const f = this.files.get(this.abs(path));
    if (!f) throw new Error(`ENOENT: ${path}`);
    return f;
  }

  async writeFile(path: string, content: string | Buffer): Promise<void> {
    this.calls.push({ op: "writeFile", arg: path });
    this.files.set(this.abs(path), Buffer.from(content));
  }

  async mkdir(path: string): Promise<void> {
    this.calls.push({ op: "mkdir", arg: path });
  }

  async access(path: string): Promise<void> {
    this.calls.push({ op: "access", arg: path });
    if (!this.files.has(this.abs(path))) throw new Error(`ENOENT: ${path}`);
  }
}
