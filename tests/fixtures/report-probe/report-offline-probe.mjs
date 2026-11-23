// Abnahmetest 34 (C.5): report.html im Browser ohne Netz. Lädt die Datei über file://, bricht jede andere Anfrage ab
// und protokolliert sie, prüft die eingebettete Schrift, Grafiken, Tabellen und horizontales Überlaufen bei 375 px.
// Läuft im Grader-Image `browser` (test:mac, --network none) und lokal, wo Playwright vorhanden ist. Kein Suiteinhalt.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { chromium } = createRequire(import.meta.url)("playwright");
const { values } = parseArgs({ options: { suite: { type: "string" }, task: { type: "string" }, artifacts: { type: "string" }, out: { type: "string" } } });

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 375, height: 800 }, offline: true });
const requests = [];
const blocked = [];
await context.route("**/*", (route) => {
  const url = route.request().url();
  if (url.startsWith("file:")) return route.continue();
  blocked.push(url);
  return route.abort();
});
const page = await context.newPage();
page.on("request", (r) => requests.push(r.url().slice(0, 60)));
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto(pathToFileURL(join(values.artifacts, "report.html")).href, { waitUntil: "load" });
const result = await page.evaluate(async () => {
  await document.fonts.load('400 16px "IBM Plex Sans"');
  await document.fonts.load('600 16px "IBM Plex Sans"');
  await document.fonts.ready;
  const faces = [...document.fonts].filter((f) => f.family.replace(/"/g, "") === "IBM Plex Sans").map((f) => `${f.weight}:${f.status}`);
  return {
    title: document.title,
    faces,
    svgs: document.querySelectorAll("figure svg").length,
    tables: document.querySelectorAll("table").length,
    sections: [...document.querySelectorAll("section[id^=bereich-]")].map((s) => s.id),
    scripts: document.scripts.length,
    overflow: document.documentElement.scrollWidth > window.innerWidth,
  };
});
await browser.close();
// Im Grader-Image ist --out eine Datei (/out/grade.json); lokal ein Ordner
const outDir = values.out.endsWith(".json") ? dirname(values.out) : values.out;
writeFileSync(join(outDir, "report-probe.json"), JSON.stringify({ ...result, requests, blocked, errors }, null, 2));
