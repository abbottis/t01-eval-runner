// Minimalgrader für das Image `browser` (nur für Softwaretests, C.4/R2). Kein Suiteinhalt.
// Prüft: Versionen aus T01_GRADER_IMAGE_VERSIONS, statischer Server auf 127.0.0.1 ohne Netz, Chromium lädt die Seite,
// eine externe Ressource wird nicht geladen, axe-core findet die eingebaute Verletzung (Eingabe ohne Beschriftung).
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const { values } = parseArgs({ options: { suite: { type: "string" }, task: { type: "string" }, artifacts: { type: "string" }, out: { type: "string" } } });
const t0 = performance.now();
const versions = JSON.parse(process.env.T01_GRADER_IMAGE_VERSIONS ?? "null");

// Statischer Server nur für die Artefakte, nur auf Loopback
const server = createServer((req, res) => {
  const file = join(values.artifacts, req.url === "/" ? "index.html" : req.url.replace(/^\/+/, ""));
  try {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(file));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
const failed = [];
page.on("requestfailed", (r) => failed.push(new URL(r.url()).host));
await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });
const title = await page.title();
const externalLoaded = await page.evaluate(() => document.querySelector("img")?.naturalWidth > 0);
const axePath = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
await page.addScriptTag({ path: axePath });
const axe = await page.evaluate(async () => (await globalThis.axe.run()).violations.map((v) => v.id));
const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
await browser.close();
server.close();

let memoryPeak = null;
try {
  memoryPeak = Number(readFileSync("/sys/fs/cgroup/memory.peak", "utf8").trim());
} catch {}
const probe = { versions, title, external_loaded: externalLoaded, failed_hosts: failed, axe_violations: axe, overflow_320: overflow, memory_peak_bytes: memoryPeak, elapsed_ms: Math.round(performance.now() - t0) };
writeFileSync(join(dirname(values.out), "probe.json"), JSON.stringify(probe));
const evidence = `title=${title} external=${externalLoaded ? "geladen" : "nicht-geladen"} axe=${axe.includes("label") ? "label" : "ohne-label"} versions=${versions ? "ok" : "fehlt"}`;
writeFileSync(values.out, JSON.stringify({ grade_version: 1, task_id: values.task, criteria: [{ id: "C1", points: 2, method: "browser-probe", evidence }], critical_flags: [] }));
