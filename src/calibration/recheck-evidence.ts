import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { JUDGE_INPUT_FILE, JudgeInput } from "../../contracts/index.ts";
import type { CalibrationJudgment } from "./metrics.ts";
import { evidenceDetail, type VoteCheck } from "./run.ts";

/**
 * Belegquote eines vorhandenen Kalibrierlaufs mit der aktuellen Prüfregel neu zählen (offline): liest `votes.jsonl`,
 * das gespeicherte Prüfmaterial `items/<id>/grade/judge/judge-input.json` und zum Vergleich die alte Zählung aus
 * `calibration.json`. Kein Modell-, Provider- oder Grader-Aufruf.
 */

export interface JudgeRecheck {
  judge_id: string;
  model: string;
  votes: number;
  total: number;
  found_before: number | null;
  found_now: number;
  missing: Array<{ item_id: string; repeat: number; evidence: string }>;
}

export interface RunRecheck {
  run: string;
  judges: JudgeRecheck[];
  /** Artefakte ohne gespeichertes Prüfmaterial; ihre Belege bleiben ungezählt */
  items_without_input: string[];
}

async function loadInput(runDir: string, itemId: string): Promise<JudgeInput | null> {
  try {
    const parsed = JudgeInput.safeParse(JSON.parse(await readFile(join(runDir, "items", itemId, "grade", "judge", JUDGE_INPUT_FILE), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function recheckRun(runDir: string): Promise<RunRecheck> {
  const lines = (await readFile(join(runDir, "votes.jsonl"), "utf8")).split("\n").filter((l) => l.trim());
  const judgments = lines.map((l) => JSON.parse(l) as CalibrationJudgment);
  let before: VoteCheck[] = [];
  try {
    before = (JSON.parse(await readFile(join(runDir, "calibration.json"), "utf8")) as { vote_checks?: VoteCheck[] }).vote_checks ?? [];
  } catch {
    before = [];
  }
  const inputs = new Map<string, JudgeInput | null>();
  for (const id of new Set(judgments.map((j) => j.item_id))) inputs.set(id, await loadInput(runDir, id));
  const byJudge = new Map<string, JudgeRecheck>();
  for (const j of judgments) {
    const input = inputs.get(j.item_id) ?? null;
    if (!input) continue;
    for (const v of j.votes) {
      const d = evidenceDetail(v, input);
      const r: JudgeRecheck = byJudge.get(v.judge_id) ?? { judge_id: v.judge_id, model: v.model, votes: 0, total: 0, found_before: 0, found_now: 0, missing: [] };
      r.votes += 1;
      r.total += d.total;
      r.found_now += d.found;
      const old = before.find((c) => c.item_id === j.item_id && c.repeat === j.repeat && c.judge_id === v.judge_id);
      r.found_before = old && r.found_before !== null ? r.found_before + old.evidence_found : null;
      r.missing.push(...d.missing.map((evidence) => ({ item_id: j.item_id, repeat: j.repeat, evidence })));
      byJudge.set(v.judge_id, r);
    }
  }
  const items_without_input = [...inputs].filter(([, i]) => i === null).map(([id]) => id);
  return { run: basename(runDir), judges: [...byJudge.values()].sort((a, b) => a.judge_id.localeCompare(b.judge_id)), items_without_input };
}

/** Alle Kalibrier- und Vorprüfungsläufe unter `runs/`, deren Name `filter` enthält. */
export async function findCalibrationRuns(runsDir: string, filter?: string): Promise<string[]> {
  const names = (await readdir(runsDir)).filter((n) => n.startsWith("calibration-") && (!filter || n.includes(filter))).sort();
  return names.map((n) => join(runsDir, n));
}

const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1).replace(".", ",")} %` : "–");

export function renderRecheckMarkdown(runs: RunRecheck[]): string {
  const out = ["# Belegquote neu gezählt", "", "Regel: aktueller Runnerstand (`evidenceCheck`, SPEC Judges, Betrieb je Aufruf). Vorher: Zählung im Lauf.", ""];
  out.push("| Lauf | Judge | Modell | Urteile | Belege | vorher gefunden | jetzt gefunden |", "|---|---|---|---:|---:|---:|---:|");
  for (const r of runs) {
    for (const j of r.judges) {
      out.push(`| ${r.run} | ${j.judge_id} | ${j.model} | ${j.votes} | ${j.total} | ${j.found_before === null ? "–" : `${j.found_before} (${pct(j.found_before, j.total)})`} | ${j.found_now} (${pct(j.found_now, j.total)}) |`);
    }
  }
  const sum = new Map<string, { total: number; before: number | null; now: number }>();
  for (const j of runs.flatMap((r) => r.judges)) {
    const s = sum.get(j.model) ?? { total: 0, before: 0, now: 0 };
    s.total += j.total;
    s.now += j.found_now;
    s.before = s.before !== null && j.found_before !== null ? s.before + j.found_before : null;
    sum.set(j.model, s);
  }
  out.push("", "## Je Modell über alle Läufe", "", "| Modell | Belege | vorher | jetzt |", "|---|---:|---:|---:|");
  for (const [m, s] of [...sum].sort()) out.push(`| ${m} | ${s.total} | ${s.before === null ? "–" : pct(s.before, s.total)} | ${pct(s.now, s.total)} |`);
  out.push("", "## Weiterhin nicht gefunden", "");
  for (const r of runs) for (const j of r.judges) for (const m of j.missing) out.push(`- ${r.run} · ${j.model} · ${m.item_id} r${m.repeat}: ${JSON.stringify(m.evidence)}`);
  const noInput = runs.filter((r) => r.items_without_input.length);
  if (noInput.length) out.push("", "## Ohne gespeichertes Prüfmaterial (nicht gezählt)", "", ...noInput.map((r) => `- ${r.run}: ${r.items_without_input.join(", ")}`));
  return `${out.join("\n")}\n`;
}
