import type { CalibrationItem, CalibrationReference, CriterionSpec, Scoring } from "../../contracts/index.ts";
import type { JudgedScore } from "../grading/aggregate.ts";
import type { JudgeVoteResult } from "../grading/judge.ts";

/**
 * Gegenprüfung der Judges gegen menschliche Referenzurteile (Konzept 6.1, Abnahmetest 45). Rein rechnerisch.
 * Verglichen werden Judge A, Judge B und der 1:1-Mittelwert. Ein gemeinsamer Fehler beider Judges wird
 * ausdrücklich gezählt und nie als Bestätigung gewertet. Die kleine Stichprobe ist kein Zuverlässigkeitsbeweis.
 */

export interface CalibrationJudgment {
  item_id: string;
  task_id: string;
  kind: CalibrationItem["kind"];
  repeat: number;
  votes: JudgeVoteResult[];
  result: JudgedScore;
}

export interface RaterMetrics {
  rater: string;
  /** Urteile mit Referenz und vollständigem Wert */
  n: number;
  false_pass: number;
  false_fail: number;
  /** Von der Referenz erwarteter kritischer Fehler, den dieser Prüfer nicht meldet (Mittelwert: keiner der beiden) */
  missed_critical: number;
  /** Gemeldeter kritischer Fehler, den die Referenz nicht vorsieht */
  extra_critical: number;
  /** Mittlere absolute Abweichung je semantischem Kriterium */
  mae_criterion: number | null;
  /** Mittlere absolute Abweichung des Aufgabenwerts */
  mae_total: number | null;
  /** Mittlere Spanne (max − min) je Kriterium über die Wiederholungen eines Artefakts */
  repeat_spread: number | null;
  /** Artefakte, deren rechnerische Bestehensentscheidung zwischen Wiederholungen wechselt */
  pass_flips: number;
}

export interface GroupMetrics {
  task_id: string;
  /** tuning: good und faulty (dürfen zur Anpassung dienen); control: nicht zur Anpassung verwendet */
  subset: "tuning" | "control";
  items: number;
  judgments: number;
  raters: RaterMetrics[];
  /** Anteil der Urteile mit mindestens einem criterion_conflict */
  conflict_rate: number | null;
  needs_review_rate: number | null;
  /** Kriterienurteile, in denen beide Judges in dieselbe Richtung von der Referenz abweichen */
  shared_errors: number;
  /** Ungültige oder fehlende Stimmen je Judge */
  invalid_votes: Record<string, number>;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function semanticIds(criteria: CriterionSpec[]): string[] {
  return criteria.filter((c) => c.check === "judge").map((c) => c.id);
}

/** Punkte eines Prüfers je semantischem Kriterium; Index 0/1 = Judge A/B, "mean" = Mittelwert */
function raterPoints(j: CalibrationJudgment, rater: number | "mean", id: string): number | null {
  const c = j.result.criteria.find((x) => x.id === id);
  if (!c) return null;
  if (rater === "mean") return c.points;
  return c.judge_points?.[rater] ?? null;
}

function raterTotal(j: CalibrationJudgment, rater: number | "mean"): number | null {
  return rater === "mean" ? j.result.total : (j.result.per_judge[rater]?.total ?? null);
}

function raterFlags(j: CalibrationJudgment, rater: number | "mean"): Set<string> {
  const judgeFlags = j.result.critical.filter((f) => f.source === "judge");
  const ids = rater === "mean" ? judgeFlags : judgeFlags.filter((f) => f.judge_id === j.votes[rater]?.judge_id);
  return new Set(ids.map((f) => f.id));
}

/** Rechnerische Bestehensentscheidung eines Prüfers: nachgewiesener Fehler oder gemeldetes Flag → nein, sonst Grenze. */
function raterPass(j: CalibrationJudgment, rater: number | "mean", scoring: Scoring): boolean | null {
  if (j.result.critical.some((f) => f.source === "deterministic")) return false;
  if (raterFlags(j, rater).size) return false;
  const t = raterTotal(j, rater);
  return t === null ? null : t >= scoring.pass_threshold;
}

export function computeMetrics(o: {
  judgments: CalibrationJudgment[];
  references: Map<string, CalibrationReference>;
  criteriaByTask: Map<string, CriterionSpec[]>;
  scoring: Scoring;
  judgeIds: [string, string];
}): GroupMetrics[] {
  const groups = new Map<string, CalibrationJudgment[]>();
  for (const j of o.judgments) {
    const key = `${j.task_id}|${j.kind === "control" ? "control" : "tuning"}`;
    groups.set(key, [...(groups.get(key) ?? []), j]);
  }
  const out: GroupMetrics[] = [];
  for (const [key, js] of [...groups.entries()].sort()) {
    const [task_id, subset] = key.split("|") as [string, "tuning" | "control"];
    const ids = semanticIds(o.criteriaByTask.get(task_id) ?? []);
    const raters: Array<[string, number | "mean"]> = [[o.judgeIds[0], 0], [o.judgeIds[1], 1], ["mittelwert", "mean"]];
    const byItem = new Map<string, CalibrationJudgment[]>();
    for (const j of js) byItem.set(j.item_id, [...(byItem.get(j.item_id) ?? []), j]);

    const raterMetrics = raters.map(([name, r]): RaterMetrics => {
      let n = 0, fp = 0, ff = 0, missed = 0, extra = 0;
      const critDev: number[] = [];
      const totDev: number[] = [];
      for (const j of js) {
        const ref = o.references.get(j.item_id);
        if (!ref) continue;
        const refPoints = new Map(ref.criteria.map((c) => [c.id, c.points]));
        for (const id of ids) {
          const p = raterPoints(j, r, id);
          const q = refPoints.get(id);
          if (p !== null && q !== undefined) critDev.push(Math.abs(p - q));
        }
        const t = raterTotal(j, r);
        if (t !== null) {
          const refTotal = j.result.technical_points + ids.reduce((s, id) => s + (refPoints.get(id) ?? 0), 0);
          totDev.push(Math.abs(t - refTotal));
        }
        const flags = raterFlags(j, r);
        const expected = new Set(ref.critical_flags.filter((f) => f.triggered).map((f) => f.id));
        // Deterministisch nachgewiesene Flags zählen nicht als Judgeleistung
        const det = new Set(j.result.critical.filter((f) => f.source === "deterministic").map((f) => f.id));
        for (const id of expected) if (!det.has(id) && !flags.has(id)) missed++;
        for (const id of flags) if (!expected.has(id)) extra++;
        const pass = raterPass(j, r, o.scoring);
        if (pass === null) continue;
        n++;
        if (pass && !ref.expected_pass) fp++;
        if (!pass && ref.expected_pass) ff++;
      }
      const spreads: number[] = [];
      let flips = 0;
      for (const reps of byItem.values()) {
        if (reps.length < 2) continue;
        for (const id of ids) {
          const ps = reps.map((j) => raterPoints(j, r, id)).filter((p): p is number => p !== null);
          if (ps.length >= 2) spreads.push(Math.max(...ps) - Math.min(...ps));
        }
        const decisions = new Set(reps.map((j) => raterPass(j, r, o.scoring)).filter((p) => p !== null));
        if (decisions.size > 1) flips++;
      }
      return { rater: name, n, false_pass: fp, false_fail: ff, missed_critical: missed, extra_critical: extra, mae_criterion: mean(critDev), mae_total: mean(totDev), repeat_spread: mean(spreads), pass_flips: flips };
    });

    let shared = 0;
    for (const j of js) {
      const ref = o.references.get(j.item_id);
      if (!ref) continue;
      const refPoints = new Map(ref.criteria.map((c) => [c.id, c.points]));
      for (const id of ids) {
        const a = raterPoints(j, 0, id);
        const b = raterPoints(j, 1, id);
        const q = refPoints.get(id);
        if (a === null || b === null || q === undefined) continue;
        if ((a > q && b > q) || (a < q && b < q)) shared++;
      }
    }
    const complete = js.filter((j) => j.votes.length === 2 && j.votes.every((v) => v.status === "valid"));
    const invalid: Record<string, number> = { [o.judgeIds[0]]: 0, [o.judgeIds[1]]: 0 };
    for (const j of js) for (const v of j.votes) if (v.status !== "valid") invalid[v.judge_id] = (invalid[v.judge_id] ?? 0) + 1;
    out.push({
      task_id,
      subset,
      items: byItem.size,
      judgments: js.length,
      raters: raterMetrics,
      conflict_rate: complete.length ? complete.filter((j) => j.result.criterion_conflicts.length > 0).length / complete.length : null,
      needs_review_rate: js.length ? js.filter((j) => j.result.review_status === "needs_review").length / js.length : null,
      shared_errors: shared,
      invalid_votes: invalid,
    });
  }
  return out;
}
