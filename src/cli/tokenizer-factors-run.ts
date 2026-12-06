import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Ledger } from "../accounting/ledger.ts";
import { analyzeFactors, renderFactorsMarkdown, type RunSource } from "../accounting/tokenizer-calibration.ts";

/**
 * `npm run tokenizer-factors -- --run <laufordner>[@<faktor>] [--run …] [--offset <token>] [--out <ordner>]`
 *
 * Ermittelt je Modell (Kandidaten und Judges) das größte Verhältnis native Inputtokens / Referenztokens
 * und die Empfehlung nach Konzept 7.4. Offline, ohne Modell- oder Netzaufruf. Das Kostenbuch wird als
 * Kopie gelesen und bleibt unverändert. `@<faktor>` ist nur für Läufe bis 55a5075 nötig, deren
 * Kostenbuch die Referenz noch nicht speichert: der im Lauf verwendete Faktor (Profil bzw. Kalibrierkonfiguration).
 * `--offset <token>` (ab v0.1.2): Empfehlung für Kandidaten mit festem Aufschlag je Request, also aus
 * (nativ − Aufschlag) / Referenz; passend zu `model.tokenizer_offset` im Profil. Judges bleiben ohne Aufschlag.
 */

export interface TokenizerFactorsDeps {
  log?: (s: string) => void;
  err?: (s: string) => void;
  now?: () => number;
}

const USAGE = "Aufruf: npm run tokenizer-factors -- --run <laufordner>[@<faktor>] [--run …] [--offset <token>] [--out <ordner>]";

export function parseRunArg(arg: string): { dir: string; factor?: number } | string {
  const at = arg.lastIndexOf("@");
  if (at < 0) return { dir: arg };
  const factor = Number(arg.slice(at + 1).replace(",", "."));
  if (!Number.isFinite(factor) || factor < 1) return `ungültiger Faktor in ${arg}`;
  return { dir: arg.slice(0, at), factor };
}

async function readLedgerCopy(dir: string): Promise<RunSource["rows"]> {
  const src = join(dir, "ledger.sqlite");
  await stat(src);
  const tmp = await mkdtemp(join(tmpdir(), "t01-factors-"));
  try {
    await copyFile(src, join(tmp, "ledger.sqlite"));
    for (const ext of ["-wal", "-shm"]) await copyFile(src + ext, join(tmp, `ledger.sqlite${ext}`)).catch(() => undefined);
    const ledger = new Ledger(join(tmp, "ledger.sqlite"));
    try {
      return ledger.listExperimentIds().flatMap((id) => ledger.listRequests(id));
    } finally {
      ledger.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function runTokenizerFactors(argv: string[], deps: TokenizerFactorsDeps = {}): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const now = deps.now ?? Date.now;
  let values: { run?: string[]; out?: string; offset?: string };
  try {
    ({ values } = parseArgs({ args: argv, options: { run: { type: "string", multiple: true }, out: { type: "string" }, offset: { type: "string" } }, strict: true }));
  } catch (e) {
    err(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  if (!values.run?.length) {
    err(USAGE);
    return 2;
  }
  const offset = values.offset === undefined ? 0 : Number(values.offset);
  if (!Number.isInteger(offset) || offset < 0) {
    err(`ungültiger Aufschlag: ${values.offset} (ganze Zahl ≥ 0)`);
    return 2;
  }
  const sources: RunSource[] = [];
  for (const arg of values.run) {
    const parsed = parseRunArg(arg);
    if (typeof parsed === "string") {
      err(parsed);
      return 2;
    }
    const dir = resolve(parsed.dir);
    let rows: RunSource["rows"];
    try {
      rows = await readLedgerCopy(dir);
    } catch {
      err(`kein Kostenbuch: ${join(dir, "ledger.sqlite")}`);
      return 2;
    }
    sources.push({ label: basename(dir), rows, ...(parsed.factor !== undefined ? { factorUsed: parsed.factor } : {}) });
  }
  const analysis = analyzeFactors(sources, offset);
  const outDir = resolve(values.out ?? join("runs", `tokenizer-factors-${new Date(now()).toISOString().replace(/[:.]/g, "-")}`));
  await mkdir(outDir, { recursive: true });
  const runs = sources.map((s) => (s.factorUsed !== undefined ? `${s.label} (Faktor im Lauf ${s.factorUsed})` : s.label));
  await writeFile(join(outDir, "tokenizer-factors.json"), `${JSON.stringify({ runs, ...analysis }, null, 2)}\n`);
  await writeFile(join(outDir, "tokenizer-factors.md"), renderFactorsMarkdown(analysis, runs));
  log(JSON.stringify({ out_dir: outDir, models: analysis.models.map((m) => ({ model: m.model, requests: m.requests, max_ratio: Number(m.max_ratio.toFixed(3)), recommended: m.recommended, ...(m.offset > 0 ? { offset: m.offset } : {}) })) }));
  return analysis.models.length ? 0 : 3;
}
