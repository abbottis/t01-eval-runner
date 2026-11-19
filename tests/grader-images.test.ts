// C.4/R2: Grader-Image je GraderRef. Vertrag, Docker-Argumente und Startprüfung mit simuliertem docker; kein Docker nötig.
// Der echte Lauf mit Chromium und axe: tests/grader-browser.mac.test.ts.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SuiteManifest } from "../contracts/index.ts";
import { DockerGraderRunner } from "../src/grading/docker-runner.ts";
import { type GraderRunSpec, SuiteGrader } from "../src/grading/suite-grader.ts";
import {
  BROWSER_BUILD_DIR,
  browserBaseImage,
  browserBuildHash,
  browserImageTag,
  type DockerFn,
  GRADER_VERSIONS_ENV,
  GraderImageMissing,
  graderImageKinds,
  resolveGraderImages,
} from "../src/sandbox/grader-images.ts";
import { PI_NODE_IMAGE } from "../src/sandbox/images.ts";

const SUITE_DIR = new URL("./fixtures/suite-mini/", import.meta.url).pathname;
const VERSIONS = { node: "22.23.3", playwright: "1.64.1", chromium: "156.0.8078.4", axe_core: "4.14.0" };
const SPEC: GraderRunSpec = { entrypoint: "graders/a5.mjs", taskId: "A5", suiteDir: "/s", artifactsDir: "/a", outDir: "/o", timeoutMs: 1000 };

const ok = (stdout = "") => ({ code: 0, stdout: Buffer.from(stdout), stderr: "" });
const fail = () => ({ code: 1, stdout: Buffer.from(""), stderr: "No such image" });

describe("R2: Vertrag GraderRef.image", () => {
  it("Standard ohne Angabe, browser zulässig, Unbekanntes abgelehnt", async () => {
    const m = JSON.parse(await readFile(join(SUITE_DIR, "manifest.json"), "utf8"));
    expect(SuiteManifest.parse(m).tasks[0]!.graders[0]!.image).toBeUndefined();
    m.tasks[0].graders[0].image = "browser";
    expect(SuiteManifest.parse(m).tasks[0]!.graders[0]!.image).toBe("browser");
    m.tasks[0].graders[0].image = "gpu";
    expect(SuiteManifest.safeParse(m).success).toBe(false);
  });

  it("sammelt die benötigten Images der gewählten Aufgaben", () => {
    expect(graderImageKinds([{ graders: [{}] }, { graders: [{ image: "browser" }, { image: "node" }] }]).sort()).toEqual(["browser", "node"]);
    expect(graderImageKinds([{ graders: [{}] }])).toEqual(["node"]);
  });
});

describe("R2: Docker-Aufruf je Image", () => {
  const browser = { kind: "browser" as const, ref: "t01-grader-browser:abc", image_id: "sha256:1", versions: VERSIONS };

  it("node: A6-Image, 1 GB, keine Versionsvariable, Isolation wie bisher", () => {
    const a = new DockerGraderRunner().args(SPEC, "n");
    expect(a).toContain(PI_NODE_IMAGE);
    expect(a.join(" ")).toContain("--network none");
    expect(a.join(" ")).toContain("--memory 1g");
    expect(a.join(" ")).toContain("--read-only");
    expect(a).not.toContain("--shm-size");
    expect(a.join(" ")).not.toContain(GRADER_VERSIONS_ENV);
  });

  it("browser: gebautes Image, eigene Limits, Versionen in der Umgebung, gleiche Isolation", () => {
    const a = new DockerGraderRunner({ images: { browser } }).args({ ...SPEC, image: "browser" }, "b");
    const s = a.join(" ");
    expect(a).toContain("t01-grader-browser:abc");
    expect(a).not.toContain(PI_NODE_IMAGE);
    expect(s).toContain("--network none");
    expect(s).toContain("--read-only");
    expect(s).toContain("--cap-drop ALL");
    expect(s).toContain("--user 1000:1000");
    expect(s).toContain("--memory 2g");
    expect(s).toContain("--shm-size 256m");
    expect(s).toContain("/tmp:rw,nosuid,nodev,size=512m");
    expect(a).toContain(`${GRADER_VERSIONS_ENV}=${JSON.stringify(VERSIONS)}`);
    expect(s).toMatch(/type=bind,src=\/s,dst=\/suite,readonly/);
    expect(s).toMatch(/type=bind,src=\/a,dst=\/artifacts,readonly/);
  });

  it("browser ohne Startprüfung: Fehler statt stillem Rückfall auf node", () => {
    expect(() => new DockerGraderRunner().args({ ...SPEC, image: "browser" }, "b")).toThrow(/nicht aufgelöst/);
  });

  it("SuiteGrader reicht das Image aus dem Manifest an den Runner", async () => {
    const m = SuiteManifest.parse(JSON.parse(await readFile(join(SUITE_DIR, "manifest.json"), "utf8")));
    const task = { ...m.tasks[1]!, graders: [{ ...m.tasks[1]!.graders[0]!, image: "browser" as const }] };
    const seen: GraderRunSpec[] = [];
    const g = new SuiteGrader({ runner: { run: async (s) => (seen.push(s), { code: 1, timedOut: false, stderrTail: "" }) }, scoring: m.scoring });
    const dir = await mkdtemp(join(tmpdir(), "t01-img-"));
    try {
      await g.grade({ task, suiteDir: SUITE_DIR, workDir: join(dir, "work") }).catch(() => {});
      expect(seen[0]?.image).toBe("browser");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("R2: Startprüfung und Bau-Hash", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "t01-build-"));
    await cp(BROWSER_BUILD_DIR, dir, { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("Tag hängt am Baukontext; jede Änderung ergibt ein anderes Tag", async () => {
    const before = await browserImageTag(dir);
    expect(before).toBe(await browserImageTag(BROWSER_BUILD_DIR));
    expect(before).toMatch(/^t01-grader-browser:[0-9a-f]{16}$/);
    await writeFile(join(dir, "package.json"), `${await readFile(join(dir, "package.json"), "utf8")} `);
    expect(await browserImageTag(dir)).not.toBe(before);
  });

  it("Basisimage im Dockerfile ist per Digest gepinnt", async () => {
    expect(await browserBaseImage()).toMatch(/^node:22\.\d+\.\d+-bookworm-slim@sha256:[0-9a-f]{64}$/);
  });

  it("Image fehlt → GraderImageMissing mit Bauhinweis, ohne weiteren Aufruf", async () => {
    const calls: string[][] = [];
    const fn: DockerFn = async (args) => (calls.push(args), fail());
    await expect(resolveGraderImages(["browser"], { dockerFn: fn, buildDir: dir })).rejects.toThrow(GraderImageMissing);
    await expect(resolveGraderImages(["browser"], { dockerFn: fn, buildDir: dir })).rejects.toThrow(/setup:grader-images/);
    expect(calls.every((c) => c[0] === "image")).toBe(true);
  });

  it("ungültige Versionsdatei → GraderImageMissing", async () => {
    const fn: DockerFn = async (args) => (args[0] === "image" ? ok("sha256:abc\n") : ok('{"node":"22.23.3"}'));
    await expect(resolveGraderImages(["browser"], { dockerFn: fn, buildDir: dir })).rejects.toThrow(/ungültig/);
  });

  it("vorhandenes Image: Tag, Image-ID, Bau-Hash, Basis und Versionen; Versionsdatei ohne Netz gelesen", async () => {
    const calls: string[][] = [];
    const fn: DockerFn = async (args) => (calls.push(args), args[0] === "image" ? ok("sha256:abc\n") : ok(JSON.stringify(VERSIONS)));
    const r = await resolveGraderImages(["browser", "node"], { dockerFn: fn, buildDir: dir });
    expect(r.browser).toEqual({
      kind: "browser",
      ref: await browserImageTag(dir),
      image_id: "sha256:abc",
      build_hash: await browserBuildHash(dir),
      base_image: await browserBaseImage(dir),
      versions: VERSIONS,
    });
    expect(r.node).toEqual({ kind: "node", ref: PI_NODE_IMAGE, image_id: "sha256:abc" });
    const runCall = calls.find((c) => c[0] === "run")!;
    expect(runCall.join(" ")).toContain("--network none");
  });
});
