import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { findCalibrationRuns, recheckRun, renderRecheckMarkdown, type RunRecheck } from "../calibration/recheck-evidence.ts";

/**
 * `npm run recheck-evidence -- (--run <laufordner> … | --runs <runs-ordner> [--filter <text>]) [--out <ordner>]`
 * Zählt die Belegquote vorhandener Kalibrierläufe mit der aktuellen Regel neu. Offline; ändert die Läufe nicht.
 */
export async function runRecheckEvidence(argv: string[], log = (s: string) => console.log(s), err = (s: string) => console.error(s)): Promise<number> {
  const usage = "Aufruf: npm run recheck-evidence -- (--run <laufordner> … | --runs <runs-ordner> [--filter <text>]) [--out <ordner>]";
  let values: { run?: string[]; runs?: string; filter?: string; out?: string };
  try {
    ({ values } = parseArgs({ args: argv, options: { run: { type: "string", multiple: true }, runs: { type: "string" }, filter: { type: "string" }, out: { type: "string" } }, strict: true }));
  } catch (e) {
    err(`${(e as Error).message}\n${usage}`);
    return 2;
  }
  const dirs = [...(values.run ?? []).map((r) => resolve(r)), ...(values.runs ? await findCalibrationRuns(resolve(values.runs), values.filter) : [])];
  if (!dirs.length) {
    err(usage);
    return 2;
  }
  const results: RunRecheck[] = [];
  for (const d of dirs) {
    try {
      results.push(await recheckRun(d));
    } catch (e) {
      err(`${d}: ${(e as Error).message}`);
      return 2;
    }
  }
  const out = resolve(values.out ?? join("runs", `evidence-recheck-${new Date().toISOString().replace(/[:.]/g, "-")}`));
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "evidence-recheck.json"), `${JSON.stringify(results, null, 2)}\n`);
  await writeFile(join(out, "evidence-recheck.md"), renderRecheckMarkdown(results));
  log(JSON.stringify({ out_dir: out, runs: results.length, judges: results.flatMap((r) => r.judges.map((j) => ({ run: r.run, model: j.model, total: j.total, before: j.found_before, now: j.found_now }))) }));
  return 0;
}
