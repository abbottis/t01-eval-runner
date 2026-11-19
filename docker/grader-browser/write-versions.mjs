// Schreibt die tatsächlich installierten Versionen des Grader-Images browser als JSON nach stdout (C.4/R2).
// Format (mit dem Suite-Thread abgestimmt): {"node","playwright","chromium","axe_core"}.
import { readFileSync } from "node:fs";

const pkg = (name) => JSON.parse(readFileSync(`/node_modules/${name}/package.json`, "utf8")).version;
const browsers = JSON.parse(readFileSync("/node_modules/playwright-core/browsers.json", "utf8")).browsers;
const shell = browsers.find((b) => b.name === "chromium-headless-shell");
if (!shell?.browserVersion) throw new Error("chromium-headless-shell fehlt in browsers.json");

process.stdout.write(
  `${JSON.stringify({ node: process.versions.node, playwright: pkg("playwright"), chromium: shell.browserVersion, axe_core: pkg("axe-core") })}\n`,
);
