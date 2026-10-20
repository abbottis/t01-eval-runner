import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { docker } from "../../src/sandbox/docker.ts";
import { prepareTrialDir, TrialSandbox } from "../../src/sandbox/trial-sandbox.ts";
import type { Harness } from "./harness.ts";

/** Hilfen für *.mac.test.ts: Sandboxen gegen den Test-Proxy aus createHarness. */

export function proxyPort(h: Harness): number {
  return Number(new URL(h.proxyUrl).port);
}

/** Legt ein Trial-Verzeichnis mit einer Eingabedatei an und startet die Sandbox dafür. */
export async function startSandbox(h: Harness, trialId: string, files: Record<string, string>): Promise<{ sandbox: TrialSandbox; trialDir: string }> {
  const src = await mkdtemp(join(tmpdir(), "t01-src-"));
  const inputs = [];
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(src, name), content);
    inputs.push({ from: join(src, name), to: name });
  }
  const trialDir = await prepareTrialDir(h.dir, trialId, inputs);
  const sandbox = await TrialSandbox.create({ trialId, trialDir, proxyPort: proxyPort(h) });
  return { sandbox, trialDir };
}

/** Führt einen Befehl im Arbeitscontainer aus (als Trial-Nutzer) und liefert Exit-Code und Ausgabe. */
export async function sh(sandbox: TrialSandbox, command: string): Promise<{ code: number | null; out: string }> {
  const r = await docker(["exec", sandbox.workName, "sh", "-c", command]);
  return { code: r.code, out: r.stdout.toString("utf8") + r.stderr };
}
