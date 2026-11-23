import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/**
 * Versionierte Berichtsschrift (Konzept 11.4): IBM Plex Sans 3.006 (SIL OFL 1.1, Lizenz in `assets/fonts/LICENSE.txt`),
 * Quelle github.com/IBM/plex, Stand master 2e90fe36 (packages/plex-sans/fonts/complete/ttf).
 * Referenzrenderer (PNG) und `report.html` nutzen nur diese Dateien; die Prüfsummen schützen vor stillem Austausch.
 */

export const FONT_FAMILY = "IBM Plex Sans";
/** Für SVG außerhalb des Berichts: Ersatzschrift, falls die Projektschrift fehlt (Konzept 11.4: keine identische Darstellung versprochen) */
export const FONT_STACK = `${FONT_FAMILY}, Arial, Helvetica, sans-serif`;

export const FONT_DIR = fileURLToPath(new URL("../../assets/fonts/", import.meta.url));

export const FONT_FILES: ReadonlyArray<{ file: string; weight: 400 | 600; sha256: string }> = [
  { file: "IBMPlexSans-Regular.ttf", weight: 400, sha256: "b47ebd72b5ce53b60f909033ff84d6fc12358cc147e2981f8c321ad3f36246b6" },
  { file: "IBMPlexSans-SemiBold.ttf", weight: 600, sha256: "c51119b25f4a296da2b66edf3201b9aa1735091ed7efc1fca0313346f3851a4d" },
];

export interface LoadedFont {
  file: string;
  path: string;
  weight: 400 | 600;
  sha256: string;
  data: Buffer;
}

/** Liest die Schriftdateien und prüft ihre Prüfsummen; Abweichung stoppt das Rendern. */
export async function loadFonts(): Promise<LoadedFont[]> {
  return Promise.all(
    FONT_FILES.map(async (f) => {
      const path = `${FONT_DIR}${f.file}`;
      const data = await readFile(path);
      const sha = createHash("sha256").update(data).digest("hex");
      if (sha !== f.sha256) throw new Error(`Berichtsschrift ${f.file}: Prüfsumme ${sha} statt ${f.sha256}`);
      return { ...f, path, data };
    }),
  );
}
