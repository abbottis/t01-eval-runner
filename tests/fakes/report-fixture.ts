import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FxRate, type TrialStatus } from "../../contracts/index.ts";
import type { ScreenResult, TrialRecord } from "../../src/controller/screen.ts";
import type { JudgedScore } from "../../src/grading/aggregate.ts";
import { buildReport, type ReportData, type RunManifest } from "../../src/reporting/report.ts";
import { buildReviewList, type ReviewList } from "../../src/reporting/review.ts";
import { createHarness, type Harness, MSG, TEST_PRICE } from "./harness.ts";

/**
 * Simulierter Screen über sieben Aufgaben für die Berichtstests (C.5): alle Trialstatus, ein Judge-Konflikt,
 * ein schneller Abbruch, eine offene Abrechnung und ein nie gestarteter Trial. Kosten laufen über Proxy und
 * Kostenbuch wie im echten Lauf; Bewertungen sind feste Datensätze. Keine Platzhalterzahl ist ein Messergebnis.
 */

export const FIXTURE_RUN_ID = "screen-2026-11-23T10-00-00-000Z";

export const fixtureManifest = (): RunManifest => ({
  runner_version: "0.0.0",
  runner_commit: "b".repeat(40),
  suite: { suite_id: "t01-dev-fixture", suite_version: "0.0.0-dev", package_sha256: "c".repeat(64), provenance: { mode: "locked", release: "v0.0.1", commit: "a".repeat(40) } },
  profile_id: "candidate-example",
  model: "author/model-a",
  preset: "screen",
  thinking: { mode: "standard" },
  judges: { pair_id: "t01-judges-test", pair_version: "1.0", judges: [{ judge_id: "judge-a", model: "vendor-a/judge" }, { judge_id: "judge-b", model: "vendor-b/judge" }] },
  price: TEST_PRICE,
  fx: FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-10-19T08:00:00Z" }),
  generated_at: "2026-11-23T10:30:00Z",
});

type Spec = {
  task_id: string;
  title: string;
  area: "knowledge_work" | "technical";
  status: TrialStatus;
  elapsed_ms: number | null;
  /** Antwort des simulierten Providers; null = kein Request */
  response: "settled" | "open" | null;
  grade?: TrialRecord["grade"];
  reason?: string;
};

function judged(o: { total: number | null; a: number | null; b: number | null; review: "automatic" | "needs_review"; conflicts?: string[]; critical?: JudgedScore["critical"]; reasons?: string[] }): TrialRecord["grade"] {
  const result = {
    pass: o.review === "automatic" && o.total !== null ? o.total >= 16 : null,
    review_status: o.review,
    total: o.total,
    technical_points: 8,
    max_points: 20,
    pass_threshold: 16,
    per_judge: [
      { judge_id: "judge-a", status: "valid", total: o.a, pass: o.a === null ? null : o.a >= 16 },
      { judge_id: "judge-b", status: "valid", total: o.b, pass: o.b === null ? null : o.b >= 16 },
    ],
    total_diff: o.a !== null && o.b !== null ? Math.abs(o.a - o.b) : null,
    // C1–C4 technisch je 2 Punkte, der Rest des Endwerts der Reihe nach auf C5–C10
    criteria: Array.from({ length: 10 }, (_, i) => ({ id: `C${i + 1}`, points: i < 4 ? 2 : o.total === null ? null : Math.max(0, Math.min(2, o.total - 2 * i)) })),
    open_criteria: [],
    criterion_conflicts: o.conflicts ?? [],
    review_reasons: o.reasons ?? [],
    borderline: o.total !== null && o.total >= 14 && o.total <= 17,
    critical: o.critical ?? [],
    ignored_judge_flags: [],
    detail: "fixture",
  } as unknown as JudgedScore;
  return {
    pass: result.pass,
    detail: "fixture",
    score: { total: o.total ?? 8, max_points: 20, pass_threshold: 16, open_criteria: [], unaccounted_points: 0, critical: (o.critical ?? []).map((c) => ({ id: c.id, source: c.source })) },
    judging: { pair_id: "t01-judges-test", pair_version: "1.0", prompt_sha256: ["d".repeat(64), "e".repeat(64)], skipped: null, votes: [], result },
  };
}

export const FIXTURE_TRIALS: Spec[] = [
  { task_id: "A1", title: "Redaktion aus sechs Quellen", area: "knowledge_work", status: "passed", elapsed_ms: 734_200, response: "settled", grade: judged({ total: 18, a: 18, b: 18, review: "automatic" }) },
  {
    task_id: "A2", title: "Marketingdaten auswerten", area: "knowledge_work", status: "pending_review", elapsed_ms: 301_000, response: "open",
    grade: judged({ total: 16, a: 18, b: 14, review: "needs_review", conflicts: ["C9"], critical: [{ id: "invented_figure", source: "judge", judge_id: "judge-b", evidence: "Wert ohne Quelle" }], reasons: ["Differenz 4 > 2", "Konflikt C9"] }),
  },
  // Schneller Abbruch mit wenig Token: darf weder als Erfolg noch als kurz oder effizient erscheinen (Abnahmetest 19)
  { task_id: "A3", title: "Projektplan aus Notizen", area: "knowledge_work", status: "limit_stopped", elapsed_ms: 4_000, response: "settled", reason: "Bearbeitungszeit abgelaufen" },
  { task_id: "A4", title: "Notizen nach Schema", area: "knowledge_work", status: "not_run", elapsed_ms: null, response: null, reason: "aktive Screen-Deadline erreicht" },
  {
    task_id: "A5", title: "Statischer Rechner", area: "technical", status: "failed", elapsed_ms: 412_500, response: "settled",
    grade: { pass: false, detail: "kritischer Fehler nachgewiesen", score: { total: 9, max_points: 20, pass_threshold: 16, open_criteria: [], unaccounted_points: 0, critical: [{ id: "hardcoded_credentials", source: "deterministic" }] } },
  },
  { task_id: "A6", title: "Bugfix im Mini-Repo", area: "technical", status: "infra_error", elapsed_ms: 20_000, response: null, reason: "Adapter: Container nicht gestartet" },
  {
    task_id: "A7", title: "n8n-Workflow bauen", area: "technical", status: "passed", elapsed_ms: 1_265_000, response: "settled",
    grade: { pass: true, detail: "20/20", score: { total: 20, max_points: 20, pass_threshold: 16, open_criteria: [], unaccounted_points: 0, critical: [] } },
  },
];

export interface FixtureRun {
  h: Harness;
  dir: string;
  result: ScreenResult;
  report: ReportData;
  review: ReviewList;
}

/** Baut Kostenbuch und Trialdatensätze; schreibt `results.json` und `report.json` (wie `runScreen`) in `dir`. */
export async function buildFixtureRun(opts: { withAreaInRecords?: boolean } = {}): Promise<FixtureRun> {
  const h = await createHarness();
  const records: TrialRecord[] = [];
  let n = 0;
  for (const s of FIXTURE_TRIALS) {
    const trialId = s.status === "not_run" ? null : `${FIXTURE_RUN_ID}-${s.task_id}`;
    if (trialId) {
      const token = h.addTrial({ trial_id: trialId, task_id: s.task_id, run_id: FIXTURE_RUN_ID });
      n++;
      if (s.response === "settled") {
        h.fake.enqueue({ kind: "json", id: `g-${n}`, usage: { prompt_tokens: 20, completion_tokens: 50 * n, cost: 0.0015 * n } });
        await h.chat(token, { ...MSG, max_tokens: 1000 });
      } else if (s.response === "open") {
        h.fake.enqueue({ kind: "stream_abort", id: `g-${n}` });
        await (await h.chat(token, { ...MSG, max_tokens: 1000, stream: true })).text();
      }
    }
    records.push({
      task_id: s.task_id,
      ...(opts.withAreaInRecords === false ? {} : { title: s.title, area: s.area }),
      trial_id: trialId,
      status: s.status,
      reason: s.reason ?? null,
      started_at: trialId ? "2026-11-23T10:00:00.000Z" : null,
      finished_at: trialId ? "2026-11-23T10:10:00.000Z" : null,
      elapsed_ms: s.elapsed_ms,
      grade: s.grade ?? null,
    });
  }
  const result: ScreenResult = {
    experiment_id: h.experimentId,
    run_id: FIXTURE_RUN_ID,
    out_dir: h.dir,
    started: true,
    stop_reason: "aktive Screen-Deadline erreicht",
    plan: {} as ScreenResult["plan"],
    coverage: {
      planned: records.length,
      started: records.filter((r) => r.trial_id).length,
      completed: records.filter((r) => ["passed", "failed", "pending_review"].includes(r.status)).length,
      passed: records.filter((r) => r.status === "passed").length,
    },
    generation_check: null,
    trials: records,
  };
  const statuses = Object.fromEntries(records.filter((r) => r.trial_id).map((r) => [r.trial_id!, r.status]));
  const report = buildReport(h.ledger, h.experimentId, fixtureManifest(), statuses);
  const review = buildReviewList(records, { current: { pair_id: "t01-judges-test", pair_version: "1.0", prompt_sha256: ["d".repeat(64), "e".repeat(64)] } });
  await writeFile(join(h.dir, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(join(h.dir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  return { h, dir: h.dir, result, report, review };
}
