import type { CriterionResult, CriticalFlag, GradeFile, Scoring } from "../../contracts/index.ts";

/**
 * Bestehensentscheidung aus den Urteilen der deterministischen Grader (Konzept 6).
 * Judges folgen in Etappe C; bis dahin bleiben Kriterien mit points = null offen.
 *
 * - Deterministisch nachgewiesener kritischer Fehler → nicht bestanden (Mittelwert höchstens diagnostisch).
 * - Gemeldeter, nicht deterministisch nachgewiesener kritischer Fehler → offen.
 * - Offene oder fehlende Kriterien → offen, außer die Grenze ist selbst mit vollen Punkten unerreichbar.
 * - Sonst: bestanden ab pass_threshold, ohne Rundung.
 */

export interface ScoreSummary {
  pass: boolean | null;
  total: number;
  max_points: number;
  pass_threshold: number;
  /** Kriterien ohne Urteil (points = null) */
  open_criteria: string[];
  /** Punkte, für die kein Grader ein Kriterium geliefert hat */
  unaccounted_points: number;
  /** Ausgelöste kritische Flags mit Herkunft */
  critical: Array<Pick<CriticalFlag, "id" | "source">>;
  criteria: CriterionResult[];
  critical_flags: CriticalFlag[];
  detail: string;
}

export function scoreGrades(grades: GradeFile[], scoring: Scoring): ScoreSummary {
  const criteria = mergeCriteria(grades);
  const flags = grades.flatMap((g) => g.critical_flags);
  const triggered = flags.filter((f) => f.triggered);
  const total = criteria.reduce((s, c) => s + (c.points ?? 0), 0);
  const open = criteria.filter((c) => c.points === null).map((c) => c.id);
  const unaccounted = Math.max(0, scoring.max_points - 2 * criteria.length);
  const reachable = total + 2 * open.length + unaccounted;
  const base = { total, max_points: scoring.max_points, pass_threshold: scoring.pass_threshold, open_criteria: open, unaccounted_points: unaccounted, criteria, critical_flags: flags };
  const critical = triggered.map((f) => ({ id: f.id, source: f.source }));
  const points = `${total}/${scoring.max_points}`;

  const proven = triggered.filter((f) => f.source === "deterministic");
  if (proven.length) {
    return { ...base, critical, pass: false, detail: `kritischer Fehler nachgewiesen: ${proven.map((f) => f.id).join(", ")} (${points})` };
  }
  if (reachable < scoring.pass_threshold) {
    return { ...base, critical, pass: false, detail: `Grenze ${scoring.pass_threshold} auch mit offenen Kriterien unerreichbar (${points})` };
  }
  const reported = triggered.filter((f) => f.source === "judge");
  if (reported.length) {
    return { ...base, critical, pass: null, detail: `kritischer Fehler gemeldet, nicht nachgewiesen: ${reported.map((f) => f.id).join(", ")}` };
  }
  if (open.length || unaccounted) {
    const missing = [open.length ? `offen: ${open.join(", ")}` : null, unaccounted ? `${unaccounted} Punkte ohne Kriterium` : null].filter(Boolean).join("; ");
    return { ...base, critical, pass: null, detail: `${missing} (bisher ${points})` };
  }
  return { ...base, critical, pass: total >= scoring.pass_threshold, detail: points };
}

/** Ein Kriterium darf nur von einem Grader beurteilt werden; offene Einträge ergänzt ein Urteil. */
function mergeCriteria(grades: GradeFile[]): CriterionResult[] {
  const byId = new Map<string, CriterionResult>();
  for (const c of grades.flatMap((g) => g.criteria)) {
    const prev = byId.get(c.id);
    if (prev && prev.points !== null && c.points !== null) throw new Error(`Kriterium ${c.id} von mehreren Gradern beurteilt`);
    if (!prev || prev.points === null) byId.set(c.id, c);
  }
  return [...byId.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}
