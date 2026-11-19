import { spawn } from "node:child_process";
import { BROWSER_BUILD_DIR, browserImageTag, resolveGraderImages } from "../sandbox/grader-images.ts";

/**
 * `npm run setup:grader-images` (C.4/R2): baut das Grader-Image `browser` aus docker/grader-browser/ mit dem
 * Tag zum aktuellen Baukontext und gibt Image-ID und installierte Versionen aus. Einmal nach jeder Änderung am
 * Baukontext nötig; braucht dabei Netz (npm, Playwright-Download, apt). Kein Modellaufruf, keine API-Kosten.
 */
async function main(): Promise<number> {
  const tag = await browserImageTag();
  console.log(`baue ${tag} aus ${BROWSER_BUILD_DIR}`);
  // Ausgabe des Baus direkt durchreichen; Proxyvariablen des Hosts darf docker build nutzen
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn("docker", ["build", "--pull", "--tag", tag, BROWSER_BUILD_DIR], { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", resolve);
  });
  if (code !== 0) {
    console.error(`docker build fehlgeschlagen (${code})`);
    return 1;
  }
  const images = await resolveGraderImages(["browser"]);
  console.log(JSON.stringify(images.browser, null, 2));
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error((e as Error).message);
    process.exit(1);
  },
);
