import type { CriterionSpec, CriticalFlag, GradeFile, Scoring } from "../../contracts/index.ts";
import type { JudgeVoteResult } from "./judge.ts";

/**
 * Zusammenführung nach Konzept 6.2 (Etappe C.1): technische Kriterien genau einmal vom zuständigen Validator,
 * semantische Kriterien als 1:1-Mittelwert der beiden Judges. Keine Rundung, keine Umgewichtung einer
 * fehlenden Stimme, kein Wegmitteln kritischer Flags. Rein rechnerisch, ohne Modellaufruf.
 */

export type ReviewStatus = "automatic" | "needs_review";

export interface CriterionOutcome {
  id: string;
  check: CriterionSpec["check"];
  scale: CriterionSpec["scale"];
  review_on_polar_disagreement: boolean;
  /** Endwert: technisch 0/1/2, semantisch Mittelwert (auch 0,5 und 1,5); null = offen */
  points: number | null;
  /** Nur semantisch: Urteile von Judge A und B in Manifest-Reihenfolge; null = Stimme fehlt */
  judge_points?: [number | null, number | null];
  /** Nur semantisch, beide Stimmen vorhanden: |A − B| */
  diff?: number | null;
  /** 0 gegen 2 (Konzept 6.2: criterion_conflict) */
  criterion_conflict: boolean;
  evidence: string[];
}

export interface JudgeTotal {
  judge_id: string;
  status: JudgeVoteResult["status"];
  /** Vollständiger diagnostischer Aufgabenwert dieses Judges: technische Punkte plus seine semantischen Punkte */
  total: number | null;
  pass: boolean | null;
}

export interface JudgedScore {
  pass: boolean | null;
  /** null: Aufgabe ohne semantische Kriterien oder Judges nicht aufgerufen */
  review_status: ReviewStatus | null;
  /** Endwert (technisch + Mittelwert); null, solange eine Stimme fehlt oder ein technisches Kriterium offen ist */
  total: number | null;
  technical_points: number;
  max_points: number;
  pass_threshold: number;
  per_judge: JudgeTotal[];
  /** |Wert A − Wert B|; null, wenn eine Stimme fehlt */
  total_diff: number | null;
  criteria: CriterionOutcome[];
  open_criteria: string[];
  criterion_conflicts: string[];
  review_reasons: string[];
  /** Grenzfall für die Prüfliste: Endwert oder ein Einzelwert in [Grenze − 2, Grenze + 1] (bei 16: 14–17, Konzept 6.2) */
  borderline: boolean;
  critical: Array<{ id: string; source: CriticalFlag["source"]; judge_id?: string; evidence: string }>;
  /** Von Judges ausgelöste Flags, die ein deterministischer Grader prüft. Sie zählen nicht, nur Diagnose (Kalibrierbefund C.4, Entscheidung 2026-11-21). */
  ignored_judge_flags: Array<{ id: string; judge_id: string }>;
  detail: string;
}

export interface AggregateInput {
  criteria: CriterionSpec[];
  grades: GradeFile[];
  /** Genau zwei Ergebnisse in Manifest-Reihenfolge, oder leer, wenn die Aufgabe keine semantischen Kriterien hat bzw. Judges nicht aufgerufen wurden */
  votes: JudgeVoteResult[];
  scoring: Scoring;
  /** Warum keine Stimmen vorliegen, obwohl die Aufgabe semantische Kriterien hat */
  judgesSkipped?: string;
}

/** Technische Kriterien und Flags aus den grade.json-Dateien; prüft, dass Grader nur ihre eigenen Kriterien bewerten. */
export function technicalPart(criteria: CriterionSpec[], grades: GradeFile[]): { outcomes: Map<string, CriterionOutcome>; flags: CriticalFlag[] } {
  const spec = new Map(criteria.map((c) => [c.id, c]));
  const outcomes = new Map<string, CriterionOutcome>();
  for (const c of criteria) {
    outcomes.set(c.id, { id: c.id, check: c.check, scale: c.scale, review_on_polar_disagreement: c.review_on_polar_disagreement, points: null, criterion_conflict: false, evidence: [] });
  }
  for (const g of grades) {
    for (const c of g.criteria) {
      const s = spec.get(c.id);
      if (!s) throw new Error(`Grader liefert Kriterium ${c.id}, das im Manifest fehlt`);
      if (s.check === "judge") {
        if (c.points !== null) throw new Error(`Kriterium ${c.id} ist ein Judge-Kriterium, der deterministische Grader darf es nicht bewerten`);
        continue;
      }
      const o = outcomes.get(c.id)!;
      if (c.points === null) continue;
      if (o.points !== null) throw new Error(`Kriterium ${c.id} von mehreren Gradern beurteilt`);
      if (s.scale === "0-2" && c.points === 1) throw new Error(`Kriterium ${c.id} ist binär, Grader liefert 1`);
      o.points = c.points;
      o.evidence.push(c.evidence);
    }
  }
  return { outcomes, flags: grades.flatMap((g) => g.critical_flags) };
}

export function aggregate(input: AggregateInput): JudgedScore {
  const { scoring } = input;
  const { outcomes, flags } = technicalPart(input.criteria, input.grades);
  const technical = input.criteria.filter((c) => c.check === "deterministic");
  const semantic = input.criteria.filter((c) => c.check === "judge");
  const technicalPoints = technical.reduce((s, c) => s + (outcomes.get(c.id)!.points ?? 0), 0);
  const technicalOpen = technical.filter((c) => outcomes.get(c.id)!.points === null).map((c) => c.id);

  const critical: JudgedScore["critical"] = flags.filter((f) => f.triggered).map((f) => ({ id: f.id, source: f.source, evidence: f.evidence }));
  const valid = input.votes.filter((v) => v.status === "valid");
  // Von Judges zählen nur Judge-Flags: Meldet ein deterministischer Grader ein Flag (ausgelöst oder nicht), entscheidet allein der Code
  const codeFlags = new Set(flags.filter((f) => f.source === "deterministic").map((f) => f.id));
  const ignoredJudgeFlags: JudgedScore["ignored_judge_flags"] = [];
  for (const v of valid) {
    for (const f of v.vote!.critical_flags.filter((x) => x.triggered)) {
      if (codeFlags.has(f.id)) ignoredJudgeFlags.push({ id: f.id, judge_id: v.judge_id });
      else critical.push({ id: f.id, source: "judge", judge_id: v.judge_id, evidence: f.evidence });
    }
  }

  // Semantische Kriterien: Stimmen eintragen, Mittelwert nur bei beiden Stimmen
  const bothValid = semantic.length > 0 && input.votes.length === 2 && valid.length === 2;
  for (const c of semantic) {
    const o = outcomes.get(c.id)!;
    const pts = [0, 1].map((i) => {
      const v = input.votes[i];
      if (v?.status !== "valid") return null;
      return v.vote!.criteria.find((x) => x.id === c.id)!.points;
    }) as [number | null, number | null];
    o.judge_points = pts;
    for (const [i, v] of input.votes.entries()) {
      const x = v.status === "valid" ? v.vote!.criteria.find((y) => y.id === c.id) : undefined;
      if (x) o.evidence.push(`${input.votes[i]!.judge_id}: ${x.evidence}`);
    }
    if (pts[0] !== null && pts[1] !== null) {
      o.diff = Math.abs(pts[0] - pts[1]);
      o.criterion_conflict = o.diff === 2;
      if (bothValid) o.points = (pts[0] + pts[1]) / 2;
    } else {
      o.diff = null;
    }
  }

  const criteria = input.criteria.map((c) => outcomes.get(c.id)!).sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  const conflicts = criteria.filter((c) => c.criterion_conflict).map((c) => c.id);
  const semanticSum = (i: 0 | 1) => semantic.reduce((s, c) => s + (outcomes.get(c.id)!.judge_points![i] ?? 0), 0);
  const perJudge: JudgeTotal[] = input.votes.map((v, i) => {
    const total = v.status === "valid" && technicalOpen.length === 0 ? technicalPoints + semanticSum(i as 0 | 1) : null;
    return { judge_id: v.judge_id, status: v.status, total, pass: total === null ? null : total >= scoring.pass_threshold };
  });
  const totalDiff = perJudge.length === 2 && perJudge[0]!.total !== null && perJudge[1]!.total !== null ? Math.abs(perJudge[0]!.total - perJudge[1]!.total) : null;
  const meanPart = semantic.reduce((s, c) => s + (outcomes.get(c.id)!.points ?? 0), 0);
  const total = technicalOpen.length === 0 && (semantic.length === 0 || bothValid) ? technicalPoints + meanPart : null;
  const open = criteria.filter((c) => c.points === null).map((c) => c.id);
  const known = technicalPoints + meanPart;
  const points = `${total ?? known}/${scoring.max_points}`;

  const lo = scoring.pass_threshold - 2;
  const hi = scoring.pass_threshold + 1;
  const inBand = (x: number | null) => x !== null && x >= lo && x <= hi;
  const borderline = inBand(total) || perJudge.some((j) => inBand(j.total));

  const base = {
    total, technical_points: technicalPoints, max_points: scoring.max_points, pass_threshold: scoring.pass_threshold,
    per_judge: perJudge, total_diff: totalDiff, criteria, open_criteria: open, criterion_conflicts: conflicts, borderline, critical,
    ignored_judge_flags: ignoredJudgeFlags,
  };

  // Deterministisch nachgewiesener kritischer Fehler: nicht bestanden, Mittelwert höchstens diagnostisch
  const proven = critical.filter((f) => f.source === "deterministic");
  if (proven.length) {
    return { ...base, pass: false, review_status: semantic.length && input.votes.length ? reviewStatusOf(reasons()) : null, review_reasons: reasons(), detail: `kritischer Fehler nachgewiesen: ${[...new Set(proven.map((f) => f.id))].join(", ")} (${points})` };
  }
  // Grenze selbst mit vollen Punkten auf allen offenen Kriterien unerreichbar. Liegen beide Stimmen vor, entscheiden
  // die Prüfregeln (Konzept 6.2): Uneinigkeit über Bestehen oder ein gemeldeter Fehler bleibt prüfbedürftig, auch wenn
  // der Mittelwert unter der Grenze liegt (Befund Vorprüfung 2026-11-10, a1-f1: 15/16, Mittel 15,5).
  const reachable = technicalPoints + 2 * technicalOpen.length + 2 * semantic.length;
  if (!bothValid && reachable < scoring.pass_threshold) {
    return { ...base, pass: false, review_status: null, review_reasons: [], detail: `Grenze ${scoring.pass_threshold} auch mit offenen Kriterien unerreichbar (${points})` };
  }
  if (technicalOpen.length) {
    return { ...base, pass: null, review_status: null, review_reasons: [], detail: `technisch offen: ${technicalOpen.join(", ")} (bisher ${points})` };
  }
  if (semantic.length === 0) {
    return { ...base, pass: total! >= scoring.pass_threshold, review_status: null, review_reasons: [], detail: points };
  }
  if (input.votes.length === 0) {
    return { ...base, pass: null, review_status: null, review_reasons: [], detail: `Judges nicht aufgerufen: ${input.judgesSkipped ?? "unbekannt"} (bisher ${points})` };
  }
  const why = reasons();
  if (why.length) return { ...base, pass: null, review_status: "needs_review", review_reasons: why, detail: `prüfbedürftig: ${why.join("; ")} (${points})` };
  return { ...base, pass: total! >= scoring.pass_threshold, review_status: "automatic", review_reasons: [], detail: points };

  function reasons(): string[] {
    const r: string[] = [];
    for (const v of input.votes) if (v.status !== "valid") r.push(`Urteil ${v.judge_id} ${v.status === "invalid" ? "ungültig" : "fehlt"}`);
    if (perJudge.length === 2 && perJudge[0]!.pass !== null && perJudge[1]!.pass !== null && perJudge[0]!.pass !== perJudge[1]!.pass) r.push("Judges entscheiden Bestehen unterschiedlich");
    if (totalDiff !== null && totalDiff > 2) r.push(`Differenz ${totalDiff} Punkte`);
    const decisive = criteria.filter((c) => c.criterion_conflict && c.review_on_polar_disagreement).map((c) => c.id);
    if (decisive.length) r.push(`criterion_conflict auf entscheidendem Kriterium: ${decisive.join(", ")}`);
    const reported = critical.filter((f) => f.source === "judge");
    if (reported.length) r.push(`kritischer Fehler gemeldet: ${[...new Set(reported.map((f) => f.id))].join(", ")}`);
    return r;
  }
}

function reviewStatusOf(reasons: string[]): ReviewStatus {
  return reasons.length ? "needs_review" : "automatic";
}
