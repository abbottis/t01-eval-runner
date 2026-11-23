// Abnahmetest 34 (C.5) auf dem Mac: report.html lädt im Grader-Image `browser` mit `--network none` vollständig,
// ohne Anfrage außer der Datei selbst; die eingebettete Schrift ist geladen. Voraussetzung: `npm run setup:grader-images`.
// Bericht aus dem simulierten Screen der Berichtstests; keine Modellaufrufe, keine Kosten.
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DockerGraderRunner } from "../src/grading/docker-runner.ts";
import { writeRunReport } from "../src/reporting/bundle.ts";
import { type ResolvedGraderImage, resolveGraderImages } from "../src/sandbox/grader-images.ts";
import { buildFixtureRun, type FixtureRun } from "./fakes/report-fixture.ts";

const PROBE_DIR = resolve(import.meta.dirname, "fixtures/report-probe");

let images: Partial<Record<"node" | "browser", ResolvedGraderImage>>;
let run: FixtureRun | null = null;
beforeAll(async () => {
  images = await resolveGraderImages(["browser"]);
}, 60_000);
afterEach(async () => {
  if (run) await run.h.cleanup();
  run = null;
});

describe("Abnahmetest 34: report.html ohne Netz (Grader-Image browser)", () => {
  it("lädt vollständig, ohne Netzanfrage, mit eingebetteter Schrift und ohne Überlauf bei 375 px", async () => {
    run = await buildFixtureRun();
    const artifactsDir = join(run.dir, "bericht");
    const outDir = join(run.dir, "probe");
    await mkdir(artifactsDir, { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeRunReport({ outDir: artifactsDir, result: run.result, report: run.report, review: run.review, renderer: { version: "0.0.0", commit: "mac-test" } });
    const res = await new DockerGraderRunner({ images }).run({ entrypoint: "report-offline-probe.mjs", taskId: "A1", suiteDir: PROBE_DIR, artifactsDir, outDir, timeoutMs: 120_000, image: "browser" });
    expect(res, res.stderrTail).toMatchObject({ code: 0, timedOut: false });
    const probe = JSON.parse(await readFile(join(outDir, "report-probe.json"), "utf8"));
    expect(probe.blocked).toEqual([]);
    expect(probe.errors).toEqual([]);
    expect(probe.requests).toHaveLength(1);
    expect(probe.requests[0]).toMatch(/^file:/);
    expect(probe.faces.sort()).toEqual(["400:loaded", "600:loaded"]);
    expect(probe).toMatchObject({ svgs: 6, scripts: 0, overflow: false, sections: ["bereich-knowledge_work", "bereich-technical"] });
  }, 180_000);
});
