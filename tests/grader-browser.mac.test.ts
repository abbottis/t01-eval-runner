// C.4/R2: Grader-Image `browser` auf dem Mac. Voraussetzung: `npm run setup:grader-images` (baut das Image einmal).
// Minimalgrader ohne Suiteinhalt: statischer Server auf 127.0.0.1, Chromium, axe-Scan, alles mit `--network none`.
// Misst Laufzeit und Speicherspitze (Ausgabe im Testlog). Keine Modellaufrufe, keine Kosten.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DockerGraderRunner } from "../src/grading/docker-runner.ts";
import { docker } from "../src/sandbox/docker.ts";
import { type ResolvedGraderImage, resolveGraderImages } from "../src/sandbox/grader-images.ts";

const SUITE = resolve(import.meta.dirname, "fixtures/grader-browser");
const PAGE = `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>T01 Probe</title></head>
<body><main><h1>Probe</h1><input type="number" id="x"><img src="https://example.com/t01-probe.png" alt="extern"></main></body></html>`;

let images: Partial<Record<"node" | "browser", ResolvedGraderImage>>;
let dir: string;
beforeAll(async () => {
  images = await resolveGraderImages(["browser"]);
}, 60_000);
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-grader-browser-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("Grader-Image browser (C.4/R2)", () => {
  it("lädt eine Seite über 127.0.0.1, scannt mit axe und lädt nichts von außen", async () => {
    const artifactsDir = join(dir, "artifacts");
    const outDir = join(dir, "out");
    await mkdir(artifactsDir, { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(join(artifactsDir, "index.html"), PAGE);

    const t0 = performance.now();
    const res = await new DockerGraderRunner({ images }).run({ entrypoint: "graders/browser-probe.mjs", taskId: "A5", suiteDir: SUITE, artifactsDir, outDir, timeoutMs: 120_000, image: "browser" });
    const wall = Math.round(performance.now() - t0);
    expect(res, res.stderrTail).toMatchObject({ code: 0, timedOut: false });

    const probe = JSON.parse(await readFile(join(outDir, "probe.json"), "utf8"));
    console.log(`R2-Messung: Container gesamt ${wall} ms, Grader ${probe.elapsed_ms} ms, Speicherspitze ${probe.memory_peak_bytes} B, Versionen ${JSON.stringify(probe.versions)}`);
    // Versionen in der Graderumgebung = Versionsdatei des Images; Node 22 wie im Vertrag
    expect(probe.versions).toEqual(images.browser!.versions);
    expect(probe.versions.node).toMatch(/^22\./);
    expect(probe.title).toBe("T01 Probe");
    // Kein Netz: das externe Bild lädt nicht
    expect(probe.external_loaded).toBe(false);
    // axe findet die eingebaute Verletzung (Eingabe ohne Beschriftung)
    expect(probe.axe_violations).toContain("label");
    expect(probe.overflow_320).toBe(false);
    const grade = JSON.parse(await readFile(join(outDir, "grade.json"), "utf8"));
    expect(grade.criteria[0].evidence).toBe("title=T01 Probe external=nicht-geladen axe=label versions=ok");
    expect((await docker(["ps", "-aq", "--filter", "label=t01.role=grader"])).stdout.toString().trim()).toBe("");
  }, 180_000);
});
