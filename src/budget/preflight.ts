import type { FxRate, JudgePair, RoutePrice, TaskEntry } from "../../contracts/index.ts";
import type { BudgetConfig } from "../../contracts/profile.ts";
import type { z } from "zod";
import { perToken } from "../accounting/usage.ts";

type Budget = z.infer<typeof BudgetConfig>;

/**
 * Planprüfungen vor dem ersten Kandidatenrequest (Konzept 7.4). Reine Rechnung,
 * kein Netz- und kein Modellaufruf (Abnahmetest 9).
 */

export interface TaskEnvelope {
  task_id: string;
  worst_case_usd: number;
}

export interface ScreenPlan {
  ok: boolean;
  tasks: TaskEnvelope[];
  candidate_worst_case_usd: number;
  candidate_worst_case_eur: number;
  candidate_limit_eur: number;
  planned_judge_eur: number;
  planned_setup_eur: number;
  total_planned_eur: number;
  reasons: string[];
}

/** Worst-Case-Hülle eines Trials: alle Limits voll ausgeschöpft, jeder Request mit Gebühr. */
export function taskWorstCaseUsd(task: TaskEntry, price: RoutePrice): number {
  const l = task.limits;
  const inputRate = Math.max(perToken(price, "input"), perToken(price, "cache_write"), perToken(price, "cache_read"));
  return l.max_input_tokens * inputRate + l.max_output_tokens * perToken(price, "output") + l.max_requests * price.request_fee;
}

/**
 * Worst-Case der Judgekosten (Etappe C.1): je Aufgabe mit Judge-Grader beide Judges, je Judge höchstens
 * `attempts` Aufrufe mit vollen Grenzen. Fehlt ein Judgetarif, wird nicht gestartet.
 */
export function judgeWorstCaseUsd(
  tasks: TaskEntry[],
  pair: JudgePair | undefined,
  prices: Record<string, RoutePrice>,
  attempts: number,
): { usd: number; missing_prices: string[] } {
  const judged = tasks.filter((t) => t.graders.some((g) => g.kind === "judge"));
  if (!judged.length || !pair) return { usd: 0, missing_prices: [] };
  let perTrial = 0;
  const missing: string[] = [];
  for (const j of pair.judges) {
    const price = prices[j.judge_id];
    if (!price) {
      missing.push(j.judge_id);
      continue;
    }
    const inputRate = Math.max(perToken(price, "input"), perToken(price, "cache_write"), perToken(price, "cache_read"));
    perTrial += attempts * (j.limits.max_input_tokens * inputRate + j.limits.max_output_tokens * perToken(price, "output") + price.request_fee);
  }
  return { usd: perTrial * judged.length, missing_prices: missing };
}

/**
 * Screen-Startregel (Konzept 7.4 „Vor dem Screen“): vollständige Kandidaten-Hülle der Trials
 * plus geplante Judge- und Setupkosten gegen Teil- und Gesamtbudget. Fehlt ein belastbarer
 * Tarif, wird nicht gestartet (Abnahmetest 3).
 */
export function planScreen(
  tasks: TaskEntry[],
  price: RoutePrice | null,
  fx: FxRate | null,
  budget: Budget,
  planned: { judge_eur: number; setup_eur: number },
): ScreenPlan {
  const reasons: string[] = [];
  if (!price) reasons.push("kein belastbarer Tarif für die Route");
  if (!fx) reasons.push("kein gespeicherter Wechselkurs");
  const env = price ? tasks.map((t) => ({ task_id: t.task_id, worst_case_usd: taskWorstCaseUsd(t, price) })) : [];
  const usd = env.reduce((s, t) => s + t.worst_case_usd, 0);
  const eur = fx ? usd * fx.eur_per_usd : Number.NaN;
  const total = eur + planned.judge_eur + planned.setup_eur;

  if (price && fx) {
    if (eur > budget.candidate_max) reasons.push(`Kandidaten-Hülle ${eur.toFixed(2)} EUR > ${budget.candidate_max.toFixed(2)} EUR`);
    if (planned.judge_eur > budget.judge_max) reasons.push(`geplante Judgekosten ${planned.judge_eur.toFixed(2)} EUR > ${budget.judge_max.toFixed(2)} EUR`);
    if (planned.setup_eur > budget.setup_max) reasons.push(`geplante Setupkosten ${planned.setup_eur.toFixed(2)} EUR > ${budget.setup_max.toFixed(2)} EUR`);
    if (total > budget.max_total) reasons.push(`Gesamtplan ${total.toFixed(2)} EUR > ${budget.max_total.toFixed(2)} EUR`);
  }

  return {
    ok: reasons.length === 0,
    tasks: env,
    candidate_worst_case_usd: usd,
    candidate_worst_case_eur: eur,
    candidate_limit_eur: budget.candidate_max,
    planned_judge_eur: planned.judge_eur,
    planned_setup_eur: planned.setup_eur,
    total_planned_eur: total,
    reasons,
  };
}

export interface VerifyForecast {
  ok: boolean;
  c_screen_eur: number;
  /** C_remaining_plan = 2 × C_screen × Sicherheitsfaktor */
  c_remaining_plan_eur: number;
  /** C_candidate_plan_total = C_screen + C_remaining_plan */
  c_candidate_plan_total_eur: number;
  total_plan_eur: number;
  reasons: string[];
}

/**
 * Verify-Startregel (Konzept 7.4 „Vor der Verify-Fortsetzung“, Abnahmetest 31, Rechenteil).
 * Bereits bezahlte Beträge werden einmal gezählt; offene Abrechnungen verhindern den Start.
 */
export function forecastVerify(
  cScreenEur: number,
  budget: Budget,
  spentAndPlanned: { judge_eur: number; setup_eur: number },
  openBilling: boolean,
): VerifyForecast {
  const remaining = 2 * cScreenEur * budget.verify_remaining_safety_factor;
  const candidateTotal = cScreenEur + remaining;
  const total = candidateTotal + spentAndPlanned.judge_eur + spentAndPlanned.setup_eur;
  const reasons: string[] = [];
  if (openBilling) reasons.push("offene Preis- oder Abrechnungsdaten aus dem Screen");
  if (candidateTotal > budget.candidate_max) reasons.push(`Kandidatenprognose ${candidateTotal.toFixed(2)} EUR > ${budget.candidate_max.toFixed(2)} EUR`);
  if (total > budget.max_total) reasons.push(`Gesamtprognose ${total.toFixed(2)} EUR > ${budget.max_total.toFixed(2)} EUR`);
  return {
    ok: reasons.length === 0,
    c_screen_eur: cScreenEur,
    c_remaining_plan_eur: remaining,
    c_candidate_plan_total_eur: candidateTotal,
    total_plan_eur: total,
    reasons,
  };
}
