import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** Verzeichnisse, die nicht zum Suitepaket gehören. */
const EXCLUDED_DIRS = new Set([".git", "node_modules"]);

export async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function listFiles(root: string, dir = root): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) out.push(...(await listFiles(root, join(dir, entry.name))));
    } else if (entry.isFile()) {
      out.push(relative(root, join(dir, entry.name)).split(sep).join("/"));
    }
    // Symlinks und Sonderdateien werden bewusst ignoriert: Sie gehören nicht in ein Suitepaket.
  }
  return out;
}

/**
 * SHA-256 eines Suitepakets, unabhängig von Dateisystemreihenfolge und Zeitstempeln:
 * sha256( für jede Datei sortiert nach POSIX-Pfad: "<pfad>\0<sha256 der datei>\n" ).
 */
export async function packageSha256(root: string): Promise<string> {
  const files = (await listFiles(root)).sort();
  const h = createHash("sha256");
  for (const f of files) {
    h.update(`${f}\0${await sha256File(join(root, f))}\n`);
  }
  return h.digest("hex");
}
