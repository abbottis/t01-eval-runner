import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { GraderImageKind } from "../../contracts/index.ts";
import { docker } from "./docker.ts";
import { PI_NODE_IMAGE } from "./images.ts";

/**
 * Laufzeitimages der Suite-Grader (C.4/R2, Runner-Vertrag C.4).
 *
 * - `node`: das gepinnte A6-Image aus `images.ts` (Standard, unverändert seit B.3b).
 * - `browser`: lokal gebaut aus `docker/grader-browser/` (Node 22, Playwright, Chromium-Headless-Shell, axe-core).
 *   Das Tag enthält einen Hash über den Baukontext; ändert sich eine Datei, passt das Tag nicht mehr und der
 *   Runner startet erst nach einem neuen Bau. Die Versionen liest der Runner aus `/opt/t01/grader-image.json`
 *   im Image und gibt sie dem Grader als `T01_GRADER_IMAGE_VERSIONS`.
 */

/** Baukontext des browser-Images, relativ zum Runner-Repo. */
export const BROWSER_BUILD_DIR = new URL("../../docker/grader-browser/", import.meta.url).pathname;
/** Dateien, die in den Bau-Hash eingehen (alles, was das Dockerfile kopiert, plus das Dockerfile selbst). */
export const BROWSER_BUILD_FILES = ["Dockerfile", "package.json", "package-lock.json", "write-versions.mjs"] as const;
export const BROWSER_IMAGE_REPO = "t01-grader-browser";
/** Datei im Image mit den installierten Versionen. */
export const GRADER_VERSIONS_FILE = "/opt/t01/grader-image.json";
/** Umgebungsvariable im Graderprozess (mit dem Suite-Thread abgestimmt). */
export const GRADER_VERSIONS_ENV = "T01_GRADER_IMAGE_VERSIONS";

export const BrowserImageVersions = z.object({
  node: z.string().min(1),
  playwright: z.string().min(1),
  chromium: z.string().min(1),
  axe_core: z.string().min(1),
});
export type BrowserImageVersions = z.infer<typeof BrowserImageVersions>;

export interface GraderContainerLimits {
  memory: string;
  cpus: string;
  pids: number;
  tmpSize: string;
  /** Größe von /dev/shm; nur gesetzt, wenn abweichend vom Docker-Standard (64 MB) */
  shmSize?: string;
}

/** Limits je Image. browser: Chromium braucht mehr Speicher, ein beschreibbares Profil unter /tmp und mehr /dev/shm (Annahmen, auf dem Mac zu messen). */
export const GRADER_LIMITS: Record<GraderImageKind, GraderContainerLimits> = {
  node: { memory: "1g", cpus: "1", pids: 256, tmpSize: "256m" },
  browser: { memory: "2g", cpus: "1", pids: 512, tmpSize: "512m", shmSize: "256m" },
};

/** Für den Ergebnisbericht und den Docker-Aufruf aufgelöstes Grader-Image. */
export interface ResolvedGraderImage {
  kind: GraderImageKind;
  /** Referenz für `docker run` */
  ref: string;
  /** Lokale Image-ID (sha256:…); bei lokalem Bau nicht über Rechner hinweg gleich */
  image_id: string | null;
  /** Nur browser: Hash des Baukontexts, Basisimage aus dem Dockerfile und installierte Versionen */
  build_hash?: string;
  base_image?: string;
  versions?: BrowserImageVersions;
}

/** sha256 über die Baudateien in fester Reihenfolge: `<name>\0<sha256 der datei>\n`. */
export async function browserBuildHash(dir = BROWSER_BUILD_DIR): Promise<string> {
  const h = createHash("sha256");
  for (const f of BROWSER_BUILD_FILES) {
    const fileHash = createHash("sha256").update(await readFile(join(dir, f))).digest("hex");
    h.update(`${f}\0${fileHash}\n`);
  }
  return h.digest("hex");
}

/** Erwartetes Tag des browser-Images zum aktuellen Baukontext. */
export async function browserImageTag(dir = BROWSER_BUILD_DIR): Promise<string> {
  return `${BROWSER_IMAGE_REPO}:${(await browserBuildHash(dir)).slice(0, 16)}`;
}

/** Basisimage aus der FROM-Zeile des Dockerfiles. */
export async function browserBaseImage(dir = BROWSER_BUILD_DIR): Promise<string> {
  const from = /^FROM\s+(\S+)/m.exec(await readFile(join(dir, "Dockerfile"), "utf8"))?.[1];
  if (!from) throw new Error("Dockerfile ohne FROM");
  return from;
}

export class GraderImageMissing extends Error {}

/** Docker-Aufrufe, austauschbar für Tests. */
export type DockerFn = (args: string[]) => Promise<{ code: number | null; stdout: Buffer; stderr: string }>;

/**
 * Löst die benötigten Grader-Images auf, bevor ein Kandidatenrequest entsteht (Konzept 12.3).
 * Fehlt das browser-Image zum aktuellen Baukontext oder ist seine Versionsdatei ungültig: GraderImageMissing.
 */
export async function resolveGraderImages(kinds: Iterable<GraderImageKind>, opts: { dockerFn?: DockerFn; buildDir?: string } = {}): Promise<Partial<Record<GraderImageKind, ResolvedGraderImage>>> {
  const run = opts.dockerFn ?? docker;
  const out: Partial<Record<GraderImageKind, ResolvedGraderImage>> = {};
  for (const kind of new Set(kinds)) {
    if (kind === "node") {
      out.node = { kind, ref: PI_NODE_IMAGE, image_id: await imageId(run, PI_NODE_IMAGE) };
      continue;
    }
    const tag = await browserImageTag(opts.buildDir);
    const id = await imageId(run, tag);
    if (!id) throw new GraderImageMissing(`Grader-Image browser fehlt (${tag}); zuerst \`npm run setup:grader-images\` ausführen`);
    // Versionsdatei ohne Netz aus dem Image lesen
    const r = await run(["run", "--rm", "--network", "none", "--entrypoint", "cat", tag, GRADER_VERSIONS_FILE]);
    const parsed = r.code === 0 ? BrowserImageVersions.safeParse(safeJson(r.stdout.toString("utf8"))) : null;
    if (!parsed?.success) throw new GraderImageMissing(`Grader-Image browser (${tag}): ${GRADER_VERSIONS_FILE} fehlt oder ist ungültig`);
    out.browser = { kind, ref: tag, image_id: id, build_hash: (await browserBuildHash(opts.buildDir)), base_image: await browserBaseImage(opts.buildDir), versions: parsed.data };
  }
  return out;
}

async function imageId(run: DockerFn, ref: string): Promise<string | null> {
  const r = await run(["image", "inspect", "--format", "{{.Id}}", ref]);
  return r.code === 0 ? r.stdout.toString("utf8").trim() || null : null;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** Images, die die gewählten Aufgaben brauchen (deterministische und Judge-Grader, ab v0.4.0 auch Ausführungsschritte). */
export function graderImageKinds(tasks: Array<{ graders: Array<{ image?: GraderImageKind | undefined; execution?: { image?: GraderImageKind | undefined } | undefined }> }>): GraderImageKind[] {
  return [...new Set(tasks.flatMap((t) => t.graders.flatMap((g) => [g.image ?? "node", ...(g.execution ? [g.execution.image ?? g.image ?? "node"] : [])])))];
}
