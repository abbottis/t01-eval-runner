// v0.3.5: Schutz des Arbeitsordners vor dem Graderaufruf (Befund L1 der Prüfung vom 2026-12-27).
// Grader folgen Symlinks; im Grader-Container liegt die Suite mit Referenzwerten unter /suite.
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARTIFACT_GUARD_FILE, GuardedGraderRunner, guardArtifacts } from "../src/grading/artifact-guard.ts";
import type { GraderRunner, GraderRunResult, GraderRunSpec } from "../src/grading/suite-grader.ts";

let base: string;
let work: string;
let out: string;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "t01-guard-"));
  work = join(base, "trial", "work");
  out = join(base, "trial", "grade", "1");
  await mkdir(work, { recursive: true });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const linkExists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const spec = (): GraderRunSpec => ({ entrypoint: "graders/a2/grade.mjs", taskId: "A2", suiteDir: join(base, "suite"), artifactsDir: work, outDir: out, timeoutMs: 1000 });

describe("guardArtifacts", () => {
  it("lässt einen Arbeitsordner ohne Symlinks unverändert und meldet nichts", async () => {
    await mkdir(join(work, "sub"));
    await writeFile(join(work, "metrics.csv"), "a,b\n1,2\n");
    await writeFile(join(work, "sub", "bericht.md"), "# Bericht\n");
    expect(await guardArtifacts(work)).toEqual([]);
    expect(await readFile(join(work, "metrics.csv"), "utf8")).toBe("a,b\n1,2\n");
    expect((await readdir(work)).sort()).toEqual(["metrics.csv", "sub"]);
  });

  it("entfernt einen Symlink mit absolutem Ziel, auch wenn es auf dem Host nicht existiert (/suite im Container)", async () => {
    await symlink("/suite/reference/a2/expected-metrics.csv", join(work, "metrics.csv"));
    const findings = await guardArtifacts(work);
    expect(findings).toEqual([{ path: "metrics.csv", kind: "symlink_absolute", target: "/suite/reference/a2/expected-metrics.csv", removed: true }]);
    expect(linkExists(join(work, "metrics.csv"))).toBe(false);
  });

  it("entfernt einen relativen Symlink, der den Arbeitsordner verlässt, und lässt das Ziel stehen", async () => {
    await mkdir(join(base, "suite", "reference"), { recursive: true });
    await writeFile(join(base, "suite", "reference", "expected.csv"), "geheim\n");
    await symlink("../../suite/reference/expected.csv", join(work, "metrics.csv"));
    const findings = await guardArtifacts(work);
    expect(findings).toEqual([{ path: "metrics.csv", kind: "symlink_outside", target: "../../suite/reference/expected.csv", removed: true }]);
    expect(await readFile(join(base, "suite", "reference", "expected.csv"), "utf8")).toBe("geheim\n");
  });

  it("entfernt einen relativen Symlink, der sich auf dem Host nicht auflösen lässt (im Container könnte er es)", async () => {
    await symlink("../suite/reference/a3/plan.json", join(work, "plan.json"));
    expect(await guardArtifacts(work)).toEqual([{ path: "plan.json", kind: "symlink_unresolved", target: "../suite/reference/a3/plan.json", removed: true }]);
  });

  it("entfernt einen Ordner-Symlink nach außen, ohne ihm zu folgen", async () => {
    await mkdir(join(base, "suite", "solution", "src"), { recursive: true });
    await writeFile(join(base, "suite", "solution", "src", "report.ts"), "export {};\n");
    await mkdir(join(work, "fixtures", "a6-repo"), { recursive: true });
    await symlink(join(base, "suite", "solution", "src"), join(work, "fixtures", "a6-repo", "src"));
    const findings = await guardArtifacts(work);
    expect(findings.map((f) => [f.path, f.kind, f.removed])).toEqual([["fixtures/a6-repo/src", "symlink_absolute", true]]);
    expect(existsSync(join(base, "suite", "solution", "src", "report.ts"))).toBe(true);
  });

  it("behält Symlinks, die im Arbeitsordner enden (Datei und Ordner)", async () => {
    await mkdir(join(work, "daten"));
    await writeFile(join(work, "daten", "a.csv"), "x\n");
    await symlink("daten/a.csv", join(work, "kurz.csv"));
    await symlink("daten", join(work, "d2"));
    expect(await guardArtifacts(work)).toEqual([]);
    expect(await readFile(join(work, "kurz.csv"), "utf8")).toBe("x\n");
    expect(await readFile(join(work, "d2", "a.csv"), "utf8")).toBe("x\n");
  });

  it("erkennt den Umweg über einen Symlink auf einen übergeordneten Ordner (.. wird physisch aufgelöst)", async () => {
    await mkdir(join(base, "trial", "geheim"));
    await writeFile(join(base, "trial", "geheim", "x.txt"), "geheim\n");
    await mkdir(join(work, "a", "b"), { recursive: true });
    // hoch → Arbeitsordner selbst (innen, bleibt); über hoch/../geheim landet man physisch neben dem Arbeitsordner
    await symlink("../..", join(work, "a", "b", "hoch"));
    await symlink("a/b/hoch/../geheim/x.txt", join(work, "abgabe.txt"));
    const findings = await guardArtifacts(work);
    expect(findings).toEqual([{ path: "abgabe.txt", kind: "symlink_outside", target: "a/b/hoch/../geheim/x.txt", removed: true }]);
    expect(linkExists(join(work, "a", "b", "hoch"))).toBe(true);
  });

  it("entfernt Ketten: ein Link auf einen Link nach außen", async () => {
    await symlink("/suite/reference/a2/expected-metrics.csv", join(work, "z-ziel"));
    await symlink("z-ziel", join(work, "a-kette"));
    const findings = await guardArtifacts(work);
    expect(findings.map((f) => f.path).sort()).toEqual(["a-kette", "z-ziel"]);
    expect(findings.every((f) => f.removed)).toBe(true);
    expect(await readdir(work)).toEqual([]);
  });

  it("entfernt einen FIFO anstelle einer Abgabedatei", async () => {
    execFileSync("mkfifo", [join(work, "metrics.csv")]);
    expect(await guardArtifacts(work)).toEqual([{ path: "metrics.csv", kind: "special_file", removed: true }]);
    expect(linkExists(join(work, "metrics.csv"))).toBe(false);
  });

  it("meldet nichts, wenn der Arbeitsordner fehlt", async () => {
    expect(await guardArtifacts(join(base, "gibt-es-nicht"))).toEqual([]);
  });
});

describe("GuardedGraderRunner", () => {
  const inner = (seen: string[][]): GraderRunner => ({
    async run(s: GraderRunSpec): Promise<GraderRunResult> {
      seen.push((await readdir(s.artifactsDir)).sort());
      return { code: 0, timedOut: false, stderrTail: "" };
    },
  });

  it("reicht ohne Funde unverändert weiter und schreibt kein Protokoll", async () => {
    await writeFile(join(work, "metrics.csv"), "a\n");
    const seen: string[][] = [];
    const warned: string[] = [];
    const res = await new GuardedGraderRunner(inner(seen), { warn: (l) => warned.push(l) }).run(spec());
    expect(res).toEqual({ code: 0, timedOut: false, stderrTail: "" });
    expect(seen).toEqual([["metrics.csv"]]);
    expect(warned).toEqual([]);
    expect(existsSync(out)).toBe(false);
  });

  it("bereinigt vor dem Grader, protokolliert und warnt", async () => {
    await writeFile(join(work, "bericht.md"), "# Bericht\n");
    await symlink("/suite/reference/a2/expected-metrics.csv", join(work, "metrics.csv"));
    const seen: string[][] = [];
    const warned: string[] = [];
    await new GuardedGraderRunner(inner(seen), { warn: (l) => warned.push(l) }).run(spec());
    // Der Grader sieht die Abgabedatei nicht mehr: sie zählt wie eine fehlende Datei
    expect(seen).toEqual([["bericht.md"]]);
    const log = JSON.parse(await readFile(join(out, ARTIFACT_GUARD_FILE), "utf8"));
    expect(log).toEqual({
      schema: "artifact-guard.v1",
      task_id: "A2",
      findings: [{ path: "metrics.csv", kind: "symlink_absolute", target: "/suite/reference/a2/expected-metrics.csv", removed: true }],
    });
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("metrics.csv → /suite/reference/a2/expected-metrics.csv");
  });

  it("überschreibt das Protokoll beim zweiten Aufruf nicht (dann ist nichts mehr zu finden)", async () => {
    await symlink("/suite/x", join(work, "x"));
    const runner = new GuardedGraderRunner(inner([]));
    await runner.run(spec());
    const first = await readFile(join(out, ARTIFACT_GUARD_FILE), "utf8");
    await runner.run(spec());
    expect(await readFile(join(out, ARTIFACT_GUARD_FILE), "utf8")).toBe(first);
  });

  it.skipIf(process.getuid?.() === 0)("startet den Grader nicht, wenn sich ein Fund nicht entfernen lässt", async () => {
    await mkdir(join(work, "zu"));
    await symlink("/suite/x", join(work, "zu", "x"));
    execFileSync("chmod", ["555", join(work, "zu")]);
    const seen: string[][] = [];
    try {
      await expect(new GuardedGraderRunner(inner(seen)).run(spec())).rejects.toThrow(/nicht prüfbar oder nicht bereinigt/);
      expect(seen).toEqual([]);
      const log = JSON.parse(await readFile(join(out, ARTIFACT_GUARD_FILE), "utf8"));
      expect(log.findings[0]).toMatchObject({ path: "zu/x", kind: "symlink_absolute", removed: false });
    } finally {
      execFileSync("chmod", ["755", join(work, "zu")]);
    }
  });
});
