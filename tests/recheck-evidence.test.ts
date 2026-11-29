// Belegquote vorhandener Kalibrierläufe offline neu zählen (Freigabe Tobias 2026-11-29).
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JUDGE_INPUT_FILE } from "../contracts/index.ts";
import { recheckRun } from "../src/calibration/recheck-evidence.ts";
import { runRecheckEvidence } from "../src/cli/recheck-evidence-run.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const vote = (judge_id: string, model: string, evidences: string[]) => ({
  judge_id, model, status: "valid", attempts: 1, error: null,
  vote: { criteria: evidences.map((evidence, i) => ({ id: `C${i + 1}`, points: 1, evidence, reason: "r" })), critical_flags: [] },
});

async function fakeRun(root: string): Promise<string> {
  const dir = join(root, "runs", "calibration-kalibrierung-2026-11-29T12-52-13-075Z");
  await mkdir(join(dir, "items", "a5-f1", "grade", "judge"), { recursive: true });
  await writeFile(join(dir, "items", "a5-f1", "grade", "judge", JUDGE_INPUT_FILE), JSON.stringify({
    judge_input_version: 1, task_id: "A5",
    material: [{ label: "README.md", text: "[Datei fehlt im Arbeitsergebnis.]" }, { label: "Artikel", text: "Belastbarer ist vor allem der Trend." }],
  }));
  const judgment = {
    item_id: "a5-f1", task_id: "A5", kind: "fail", repeat: 1, result: null,
    votes: [
      vote("judge-a", "openai/gpt-6.1-sol", ["[Datei fehlt im Arbeitsergebnis.]", "Belastbarer ist vor allem der Trend."]),
      vote("judge-b", "qwen/qwen4-max", ["[Datei fehlt im Arbeitsergebnis.]", "Belastbar ist vor allem der Trend."]),
    ],
  };
  await writeFile(join(dir, "votes.jsonl"), `${JSON.stringify(judgment)}\n`);
  await writeFile(join(dir, "calibration.json"), JSON.stringify({
    vote_checks: [
      { item_id: "a5-f1", repeat: 1, judge_id: "judge-a", validity: "valid", attempts: 1, error: null, evidence_found: 1, evidence_total: 2 },
      { item_id: "a5-f1", repeat: 1, judge_id: "judge-b", validity: "valid", attempts: 1, error: null, evidence_found: 0, evidence_total: 2 },
    ],
  }));
  return dir;
}

describe("npm run recheck-evidence", () => {
  it("zählt mit der aktuellen Regel, vergleicht mit der Zählung im Lauf und listet die Restfälle", async () => {
    const root = await mkdtemp(join(tmpdir(), "t01-recheck-"));
    dirs.push(root);
    const dir = await fakeRun(root);
    const before = await readFile(join(dir, "votes.jsonl"), "utf8");
    const r = await recheckRun(dir);
    expect(r.judges).toEqual([
      { judge_id: "judge-a", model: "openai/gpt-6.1-sol", votes: 1, total: 2, found_before: 1, found_now: 2, missing: [] },
      { judge_id: "judge-b", model: "qwen/qwen4-max", votes: 1, total: 2, found_before: 0, found_now: 1, missing: [{ item_id: "a5-f1", repeat: 1, evidence: "Belastbar ist vor allem der Trend." }] },
    ]);
    expect(r.items_without_input).toEqual([]);

    const out = join(root, "out");
    const logs: string[] = [];
    expect(await runRecheckEvidence(["--runs", join(root, "runs"), "--filter", "2026-11-29", "--out", out], (s) => logs.push(s))).toBe(0);
    const md = await readFile(join(out, "evidence-recheck.md"), "utf8");
    expect(md).toContain("| qwen/qwen4-max | 2 | 0,0 % | 50,0 % |");
    expect(md).toContain('a5-f1 r1: "Belastbar ist vor allem der Trend."');
    expect(JSON.parse(logs[0]!).runs).toBe(1);
    expect(await readFile(join(dir, "votes.jsonl"), "utf8")).toBe(before);
  });

  it("ohne Lauf: Fehlercode 2; Artefakt ohne Prüfmaterial wird ausgewiesen", async () => {
    expect(await runRecheckEvidence([], () => {}, () => {})).toBe(2);
    const root = await mkdtemp(join(tmpdir(), "t01-recheck-"));
    dirs.push(root);
    const dir = await fakeRun(root);
    await rm(join(dir, "items"), { recursive: true });
    const r = await recheckRun(dir);
    expect(r.judges).toEqual([]);
    expect(r.items_without_input).toEqual(["a5-f1"]);
  });
});
