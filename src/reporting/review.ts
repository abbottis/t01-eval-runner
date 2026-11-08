import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { HumanReview } from "../../contracts/index.ts";
import type { TrialRecord } from "../controller/screen.ts";
import type { JudgedScore } from "../grading/aggregate.ts";
import { formatIssues } from "../util/zod-issues.ts";

/**
 * Prüfliste nach dem Lauf (Konzept 6.2): abweichende Urteile, kritische Flags und Grenzfälle.
 * Liest nur gespeicherte Ergebnisse und menschliche Prüfungen; ruft kein Modell auf (Abnahmetest 40).
 * Eine abweichende Judgeversion wird nur markiert; eine Nachbewertung startet nie von selbst.
 */

export interface JudgeVersion {
  pair_id: string;
  pair_version: string;
  prompt_sha256: string[];
}

export interface ReviewItem {
  trial_id: string;
  task_id: string;
  status: TrialRecord["status"];
  /** automatic, needs_review oder checked (menschlich geprüft); null ohne semantische Bewertung */
  review_status: "automatic" | "needs_review" | "checked" | null;
  total: number | null;
  per_judge: Array<{ judge_id: string; total: number | null; status: string }>;
  reasons: string[];
  borderline: boolean;
  criterion_conflicts: string[];
  critical: Array<{ id: string; source: string; judge_id?: string; evidence: string }>;
  /** Bewertet mit einer anderen Paar- oder Promptversion als der aktuellen; keine automatische Nachbewertung */
  outdated_judge_version: boolean;
  /** Zusätzliche Endwertung aus einer menschlichen Prüfung, mit Herkunft; Judgewerte bleiben unverändert */
  human: { reviewer: string; reviewed_at: string; total: number; pass: boolean; note?: string } | null;
}

export interface ReviewList {
  items: ReviewItem[];
  /** Fälle, die vor Veröffentlichung eines Profilvergleichs geprüft werden müssen (needs_review, Flags, Grenzfälle) */
  must_review: string[];
}

export function buildReviewList(records: TrialRecord[], opts: { current: JudgeVersion | null; humanReviews?: Map<string, HumanReview> }): ReviewList {
  const items: ReviewItem[] = [];
  for (const r of records) {
    const j = r.grade?.judging;
    if (!r.trial_id || !j) continue;
    const res = j.result;
    const outdated =
      opts.current !== null &&
      j.pair_id !== null &&
      (j.pair_id !== opts.current.pair_id || j.pair_version !== opts.current.pair_version || j.prompt_sha256.join(",") !== opts.current.prompt_sha256.join(","));
    const human = opts.humanReviews?.get(r.trial_id) ?? null;
    items.push({
      trial_id: r.trial_id,
      task_id: r.task_id,
      status: r.status,
      review_status: human ? "checked" : res.review_status,
      total: res.total,
      per_judge: res.per_judge.map((p) => ({ judge_id: p.judge_id, total: p.total, status: p.status })),
      reasons: [...res.review_reasons, ...(j.skipped ? [`Judges nicht aufgerufen: ${j.skipped}`] : [])],
      borderline: res.borderline,
      criterion_conflicts: res.criterion_conflicts,
      critical: res.critical,
      outdated_judge_version: outdated,
      human: human ? applyHuman(res, human) : null,
    });
  }
  const must = items.filter((i) => i.review_status === "needs_review" || i.critical.some((c) => c.source === "judge") || i.borderline).map((i) => i.trial_id);
  return { items, must_review: must };
}

/** Korrigierte Endwertung: geprüfte Kriterien ersetzen den Mittelwert, bestätigte Flags verhindern Bestehen. */
function applyHuman(res: JudgedScore, h: HumanReview): NonNullable<ReviewItem["human"]> {
  const byId = new Map(h.criteria.map((c) => [c.id, c.points]));
  const total = res.criteria.reduce((s, c) => s + (byId.get(c.id) ?? c.points ?? 0), 0);
  const confirmed = h.critical_flags.some((f) => f.confirmed);
  const proven = res.critical.some((c) => c.source === "deterministic");
  return { reviewer: h.reviewer, reviewed_at: h.reviewed_at, total, pass: !confirmed && !proven && total >= res.pass_threshold, ...(h.note ? { note: h.note } : {}) };
}

/** Liest `reviews/<trial_id>.json` eines Laufordners; fehlt der Ordner, gibt es keine Prüfungen. */
export async function loadHumanReviews(runDir: string): Promise<Map<string, HumanReview>> {
  const dir = join(runDir, "reviews");
  const out = new Map<string, HumanReview>();
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch {
    return out;
  }
  for (const n of names) {
    const parsed = HumanReview.safeParse(JSON.parse(await readFile(join(dir, n), "utf8")));
    if (!parsed.success) throw new Error(formatIssues(`reviews/${n}`, parsed.error).join("; "));
    out.set(parsed.data.trial_id, parsed.data);
  }
  return out;
}

const num = (v: number | null) => (v === null ? "offen" : String(v));

export function renderReviewMarkdown(list: ReviewList): string {
  const out = ["# Prüfliste", ""];
  if (!list.items.length) return `${out.join("\n")}Keine Aufgabe mit semantischer Bewertung.\n`;
  out.push(`Vor Veröffentlichung eines Profilvergleichs zu prüfen: ${list.must_review.length ? list.must_review.join(", ") : "nichts"}.`, "");
  out.push("| Trial | Aufgabe | Status | Prüfstatus | Endwert | Einzelwerte | Grenzfall | Konflikte | Gründe |", "|---|---|---|---|---:|---|---|---|---|");
  for (const i of list.items) {
    const single = i.per_judge.map((p) => `${p.judge_id} ${num(p.total)}`).join(", ");
    const reasons = [...i.reasons, ...(i.outdated_judge_version ? ["ältere Judgeversion"] : []), ...(i.human ? [`geprüft von ${i.human.reviewer}: ${i.human.total} (${i.human.pass ? "bestanden" : "nicht bestanden"})`] : [])];
    out.push(`| ${i.trial_id} | ${i.task_id} | ${i.status} | ${i.review_status ?? "-"} | ${num(i.total)} | ${single || "-"} | ${i.borderline ? "ja" : "nein"} | ${i.criterion_conflicts.join(", ") || "-"} | ${reasons.join("; ").replace(/\|/g, "/") || "-"} |`);
  }
  const flags = list.items.flatMap((i) => i.critical.map((c) => ({ ...c, trial: i.trial_id })));
  if (flags.length) {
    out.push("", "## Kritische Flags", "");
    for (const f of flags) out.push(`- ${f.trial}: ${f.id} (${f.source}${f.judge_id ? `, ${f.judge_id}` : ""}): ${f.evidence}`);
  }
  out.push("");
  return out.join("\n");
}
