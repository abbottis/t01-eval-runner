import { lstat, mkdir, readdir, readFile, readlink, realpath, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ExecutionRunSpec, GraderRunner, GraderRunResult, GraderRunSpec } from "./suite-grader.ts";

/**
 * Schutz des Arbeitsordners vor dem Graderaufruf (v0.3.5, Befund L1 der Prüfung vom 2026-12-27).
 *
 * Die Suite-Grader lesen Dateien unter /artifacts mit normalen Dateizugriffen und folgen dabei Symlinks.
 * Im Grader-Container liegt die ganze Suite unter /suite, auch Referenzwerte und Referenzlösungen. Ein
 * Kandidat mit Shell konnte deshalb eine Abgabedatei als Symlink auf eine Referenzdatei anlegen und
 * bekam deren Inhalt bewertet (nachgewiesen für A2 und A3).
 *
 * Regel: Ein Symlink bleibt nur, wenn sein Ziel relativ angegeben ist UND er sich auf dem Host
 * vollständig auflösen lässt UND das Ergebnis im Arbeitsordner liegt. Alles andere wird entfernt:
 * absolute Ziele (im Container zeigen sie in dessen Dateisystem, etwa /suite), Ziele außerhalb,
 * nicht auflösbare Ziele (auf dem Host unauflösbar heißt nicht, dass sie es im Container sind).
 * Sonderdateien (FIFO, Socket, Gerät) werden ebenfalls entfernt: Ein FIFO anstelle einer Abgabedatei
 * hält den Grader bis zum Zeitlimit auf.
 *
 * Warum das reicht: Ein behaltener Symlink löst sich auf dem Host innerhalb des Arbeitsordners auf.
 * Im Container hat /artifacts denselben Inhalt, die Auflösung endet dort also an derselben Stelle
 * oder, falls der Weg den Ordner zwischendurch verlässt, im Leeren.
 *
 * Für Arbeitsordner ohne Symlinks und Sonderdateien ändert sich nichts; dort wird nichts geschrieben.
 * Entferntes steht mit Pfad und Ziel in `<outDir>/artifact-guard.json`.
 *
 * Die Hülle sitzt um den GraderRunner und nicht im SuiteGrader oder DockerGraderRunner: In v0.3.5 blieben so die
 * Dateien des damaligen Trialpfad-Nachweises byte-gleich. Seit v0.4.0 steht diese Datei selbst im Nachweis
 * (tests/trial-path-v040.test.ts) und schützt auch den Ausführungsschritt (`execute`).
 */

export const ARTIFACT_GUARD_FILE = "artifact-guard.json";
export const ARTIFACT_GUARD_SCHEMA = "artifact-guard.v1";

export type GuardFindingKind =
  /** Symlink mit absolutem Ziel */
  | "symlink_absolute"
  /** Symlink, dessen Ziel außerhalb des Arbeitsordners liegt */
  | "symlink_outside"
  /** Symlink, der sich auf dem Host nicht auflösen lässt (kein Ziel, Schleife) */
  | "symlink_unresolved"
  /** FIFO, Socket oder Gerätedatei */
  | "special_file"
  /** Ordner oder Eintrag nicht lesbar; nichts entfernt */
  | "unreadable";

export interface GuardFinding {
  /** Pfad relativ zum Arbeitsordner, mit `/` getrennt */
  path: string;
  kind: GuardFindingKind;
  /** Ziel des Symlinks, wie es im Link steht */
  target?: string;
  /** true, wenn der Eintrag entfernt wurde */
  removed: boolean;
  /** Fehlertext, wenn Lesen oder Entfernen scheiterte */
  error?: string;
}

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);

/**
 * Prüft den Arbeitsordner und entfernt Symlinks nach außen und Sonderdateien. Gibt die Funde zurück,
 * leer bei einem unauffälligen Ordner. Fehlt der Ordner, gibt es nichts zu prüfen.
 */
export async function guardArtifacts(dir: string): Promise<GuardFinding[]> {
  let root: string;
  try {
    // Symlinks oberhalb des Arbeitsordners sind erlaubt (z. B. /var → /private/var auf macOS)
    root = await realpath(dir);
  } catch {
    return [];
  }
  const findings: GuardFinding[] = [];
  const rel = (p: string) => relative(root, p).split(sep).join("/");
  const remove = async (p: string, f: Omit<GuardFinding, "path" | "removed">) => {
    try {
      await unlink(p);
      findings.push({ path: rel(p), ...f, removed: true });
    } catch (e) {
      findings.push({ path: rel(p), ...f, removed: false, error: (e as Error).message });
    }
  };

  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    let entries;
    try {
      // Dirent-Typen stammen aus lstat: Symlinks werden hier nicht verfolgt
      entries = await readdir(current, { withFileTypes: true });
    } catch (e) {
      findings.push({ path: rel(current) || ".", kind: "unreadable", removed: false, error: (e as Error).message });
      continue;
    }
    // Feste Reihenfolge, damit das Protokoll reproduzierbar ist
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const p = join(current, entry.name);
      let st;
      try {
        st = await lstat(p);
      } catch (e) {
        findings.push({ path: rel(p), kind: "unreadable", removed: false, error: (e as Error).message });
        continue;
      }
      if (st.isSymbolicLink()) {
        const target = await readlink(p).catch(() => "");
        if (target === "") {
          await remove(p, { kind: "symlink_unresolved" });
          continue;
        }
        if (isAbsolute(target)) {
          await remove(p, { kind: "symlink_absolute", target });
          continue;
        }
        let resolved: string;
        try {
          resolved = await realpath(p);
        } catch {
          await remove(p, { kind: "symlink_unresolved", target });
          continue;
        }
        if (!inside(root, resolved)) await remove(p, { kind: "symlink_outside", target });
      } else if (st.isDirectory()) {
        stack.push(p);
      } else if (!st.isFile()) {
        await remove(p, { kind: "special_file" });
      }
    }
  }
  return findings;
}

/**
 * Summe der Funde eines Trials aus allen `artifact-guard.json` unter `<trial>/grade/<n>/` (v0.4.0, für Ergebnis und
 * Bericht, Konzept 6.4). null, wenn kein Protokoll existiert, also nichts gefunden wurde.
 */
export async function guardSummary(gradeDir: string): Promise<{ removed: number; left: number } | null> {
  let subdirs: string[];
  try {
    subdirs = (await readdir(gradeDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return null;
  }
  let removed = 0;
  let left = 0;
  let seen = false;
  for (const d of subdirs) {
    let findings: GuardFinding[];
    try {
      findings = (JSON.parse(await readFile(join(gradeDir, d, ARTIFACT_GUARD_FILE), "utf8")) as { findings?: GuardFinding[] }).findings ?? [];
    } catch {
      continue;
    }
    seen = true;
    removed += findings.filter((f) => f.removed).length;
    left += findings.filter((f) => !f.removed).length;
  }
  return seen ? { removed, left } : null;
}

export interface GuardedGraderRunnerOptions {
  /** Meldung an die Konsole, wenn etwas gefunden wurde */
  warn?: (line: string) => void;
}

/**
 * Führt vor jedem Graderaufruf `guardArtifacts` auf dem Arbeitsordner aus und reicht dann unverändert weiter.
 * Lässt sich ein Fund nicht entfernen oder ein Ordner nicht lesen, startet der Grader nicht (Fehler).
 */
export class GuardedGraderRunner implements GraderRunner {
  constructor(
    private readonly inner: GraderRunner,
    private readonly opts: GuardedGraderRunnerOptions = {},
  ) {}

  async run(spec: GraderRunSpec): Promise<GraderRunResult> {
    await this.guard(spec.artifactsDir, spec.outDir, spec.taskId);
    return this.inner.run(spec);
  }

  /**
   * Ausführungsschritt (v0.4.0): derselbe Schutz davor. Das Protokoll liegt im Ordner des Schritts, nicht in /out,
   * denn /out ist für den Kandidatencode beschreibbar. Kann der innere Prüferlauf keine Ausführungsschritte, ist das
   * ein Fehler und kein stilles Überspringen.
   */
  async execute(spec: ExecutionRunSpec): Promise<GraderRunResult> {
    if (!this.inner.execute) throw new Error("Ausführungsschritt verlangt, aber der Prüferlauf unterstützt ihn nicht");
    await this.guard(spec.artifactsDir, spec.stepDir, spec.taskId);
    return this.inner.execute(spec);
  }

  /** Prüft den Arbeitsordner, protokolliert Funde unter `logDir` und wirft, wenn etwas stehen blieb. */
  private async guard(artifactsDir: string, logDir: string, taskId: string): Promise<void> {
    const spec = { artifactsDir, outDir: logDir, taskId };
    const findings = await guardArtifacts(spec.artifactsDir);
    if (findings.length) {
      // Nur bei Funden: unauffällige Läufe behalten genau die bisherigen Dateien
      await mkdir(spec.outDir, { recursive: true });
      await writeFile(join(spec.outDir, ARTIFACT_GUARD_FILE), `${JSON.stringify({ schema: ARTIFACT_GUARD_SCHEMA, task_id: spec.taskId, findings }, null, 2)}\n`);
      const removed = findings.filter((f) => f.removed);
      const kept = findings.length - removed.length;
      this.opts.warn?.(
        `${spec.taskId}: Arbeitsordner vor der Bewertung bereinigt: ${removed.length} entfernt${kept ? `, ${kept} nicht entfernbar oder nicht lesbar` : ""} (${findings
          .slice(0, 5)
          .map((f) => `${f.path}${f.target ? ` → ${f.target}` : ""}`)
          .join(", ")}${findings.length > 5 ? ", …" : ""}); Protokoll ${ARTIFACT_GUARD_FILE}`,
      );
    }
    // Blieb etwas stehen, kann der Grader ihm weiter folgen: dann lieber kein Urteil (Graderfehler → pending_review)
    const left = findings.filter((f) => !f.removed);
    if (left.length) throw new Error(`Arbeitsordner nicht prüfbar oder nicht bereinigt (${left.map((f) => `${f.path}: ${f.error ?? f.kind}`).slice(0, 3).join("; ")}); siehe ${ARTIFACT_GUARD_FILE}`);
  }
}
