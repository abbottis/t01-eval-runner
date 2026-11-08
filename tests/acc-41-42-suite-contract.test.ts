// Abnahmetests 41 und 42 (Konzept 14.2): Suite nur über Manifest + Lockfile, kein stilles latest,
// inkompatible Schnittstelle stoppt vor jedem kostenpflichtigen Aufruf.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SuiteLock } from "../contracts/index.ts";
import { loadSuite, SuiteContractError } from "../src/suite/load.ts";
import { packageSha256 } from "../src/suite/package-hash.ts";

const FIXTURE = new URL("./fixtures/suite-mini/", import.meta.url).pathname;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "suite-"));
  await cp(FIXTURE, dir, { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function lockFor(suiteDir: string, overrides: Partial<SuiteLock> = {}): Promise<SuiteLock> {
  return SuiteLock.parse({
    lock_version: 1,
    suite_id: "t01-dev-fixture",
    release: "v0.0.1",
    commit: "a".repeat(40),
    package_sha256: await packageSha256(suiteDir),
    source: "fixture",
    locked_at: "2026-10-19T08:00:00Z",
    ...overrides,
  });
}

async function editManifest(fn: (m: Record<string, unknown>) => void): Promise<void> {
  const path = join(dir, "manifest.json");
  const m = JSON.parse(await readFile(path, "utf8"));
  fn(m);
  await writeFile(path, JSON.stringify(m, null, 2));
}

describe("Abnahmetest 41: Suite nur über Vertrag laden", () => {
  it("lädt eine gesperrte, kompatible Suite", async () => {
    const suite = await loadSuite({ dir, lock: await lockFor(dir) });
    expect(suite.manifest.tasks.map((t) => t.task_id)).toEqual(["A2", "A6"]);
    expect(suite.provenance).toEqual({ mode: "locked", release: "v0.0.1", commit: "a".repeat(40) });
  });

  it("lädt eine neue kompatible Suiteversion ohne Änderung am Runner", async () => {
    await editManifest((m) => {
      m.suite_version = "0.0.2-dev";
    });
    const suite = await loadSuite({ dir, lock: await lockFor(dir) });
    expect(suite.manifest.suite_version).toBe("0.0.2-dev");
  });

  it("stoppt bei inkompatibler Runner-Schnittstelle", async () => {
    await editManifest((m) => {
      m.runner_api = 2;
    });
    await expect(loadSuite({ dir, lock: await lockFor(dir) })).rejects.toThrow(/Runner-Schnittstelle 2/);
  });

  it("stoppt bei unbekannter Manifestversion", async () => {
    await editManifest((m) => {
      m.manifest_version = 2;
    });
    await expect(loadSuite({ dir, lock: await lockFor(dir) })).rejects.toBeInstanceOf(SuiteContractError);
  });

  it("stoppt, wenn eine Eingabedatei nicht zur Prüfsumme passt", async () => {
    const lock = await lockFor(dir);
    await writeFile(join(dir, "inputs/a2-daten.csv"), "manipuliert\n");
    await expect(loadSuite({ dir, lock })).rejects.toThrow(/Prüfsumme weicht ab: inputs\/a2-daten.csv/);
  });

  it("lädt einen Höchstwert je Request unter dem Outputrahmen und lehnt einen zu hohen ab", async () => {
    const setPerRequest = (v: number) =>
      editManifest((m) => {
        ((m.tasks as Array<{ limits: Record<string, number> }>)[0]!.limits).max_output_tokens_per_request = v;
      });
    await setPerRequest(4000);
    const suite = await loadSuite({ dir, devMode: true });
    expect(suite.manifest.tasks[0]!.limits.max_output_tokens_per_request).toBe(4000);
    await setPerRequest(16_000); // gleich dem Trialrahmen: kein Platz für einen Retry
    await expect(loadSuite({ dir, devMode: true })).rejects.toThrow(/max_output_tokens_per_request/);
  });

  it("lädt einen Reasoning-Anteil zwischen 0 und 1 und lehnt Werte außerhalb ab (SPEC 12)", async () => {
    const setShare = (v: number) =>
      editManifest((m) => {
        ((m.tasks as Array<{ limits: Record<string, number> }>)[0]!.limits).max_reasoning_share = v;
      });
    await setShare(0.5);
    expect((await loadSuite({ dir, devMode: true })).manifest.tasks[0]!.limits.max_reasoning_share).toBe(0.5);
    for (const bad of [0, 1, 1.5]) {
      await setShare(bad);
      await expect(loadSuite({ dir, devMode: true })).rejects.toThrow(/max_reasoning_share/);
    }
  });

  it("stoppt bei fehlender Datei", async () => {
    await rm(join(dir, "rubrics/a6.json"));
    await expect(loadSuite({ dir, devMode: true })).rejects.toThrow(/A6: Datei fehlt: rubrics\/a6.json/);
  });
});

describe("Abnahmetest 42: kein stilles latest, Inhalt gebunden", () => {
  it.each(["latest", "main", "HEAD"])("lehnt beweglichen Stand %s als Release ab", async (release) => {
    await expect(lockFor(dir, { release })).rejects.toThrow(/beweglicher Stand/);
  });

  it("verlangt vollständigen Commit und Paketprüfsumme", async () => {
    await expect(lockFor(dir, { commit: "abc123" })).rejects.toThrow();
    await expect(lockFor(dir, { package_sha256: "" })).rejects.toThrow();
  });

  it("erkennt ein verändertes Paket, auch außerhalb der Manifestdateien", async () => {
    const lock = await lockFor(dir);
    await writeFile(join(dir, "graders-extra.ts"), "// nachträglich eingeschoben\n");
    await expect(loadSuite({ dir, lock })).rejects.toThrow(/Paketprüfsumme weicht/);
  });

  it("lehnt ein Lockfile einer anderen Suite ab", async () => {
    await expect(loadSuite({ dir, lock: await lockFor(dir, { suite_id: "andere-suite" }) })).rejects.toThrow(
      /gehört zu Suite andere-suite/,
    );
  });

  it("lädt ohne Lockfile nur im Entwicklungsmodus und kennzeichnet den Stand", async () => {
    await expect(loadSuite({ dir })).rejects.toThrow(/kein Lockfile/);
    const suite = await loadSuite({ dir, devMode: true });
    expect(suite.provenance).toEqual({ mode: "dev_unreleased", path: dir });
  });

  it("Paketprüfsumme ist unabhängig vom Kopierort", async () => {
    expect(await packageSha256(dir)).toBe(await packageSha256(FIXTURE));
  });
});
