import { z } from "zod";
import { TaskId } from "./common.ts";

/**
 * Ergebnisdatei eines deterministischen Graders (`grade.json`, Version 1), abgestimmt mit der Suite (Etappe B.3).
 * Der Grader urteilt nur; Summe und Bestehen berechnet der Runner (Konzept 6).
 */

export const CriterionId = z.string().regex(/^C[1-9][0-9]*$/, "Kriterium wie C1 … C10");

export const CriterionResult = z.object({
  id: CriterionId,
  // 0, 1 oder 2 Punkte; null = dieser Grader urteilt nicht, das Kriterium bleibt für den Judge offen
  points: z.union([z.literal(0), z.literal(1), z.literal(2), z.null()]),
  // Kurzbezeichnung der Prüfmethode, z. B. "schema", "referenzwert", "versteckter-test"
  method: z.string().min(1),
  // Beleg für das Urteil (Fundstelle, Abweichung, Testausgabe), gekürzt
  evidence: z.string(),
});

export const CriticalFlag = z.object({
  id: z.string().min(1),
  triggered: z.boolean(),
  evidence: z.string(),
  // deterministic: nachgewiesen → nicht bestanden; judge: gemeldet → prüfbedürftig (Konzept 6, Tabelle)
  source: z.enum(["deterministic", "judge"]),
});

export const GradeFile = z
  .object({
    grade_version: z.literal(1),
    task_id: TaskId,
    criteria: z.array(CriterionResult),
    critical_flags: z.array(CriticalFlag),
  })
  .superRefine((g, ctx) => {
    const seen = new Set<string>();
    for (const c of g.criteria) {
      if (seen.has(c.id)) ctx.addIssue({ code: "custom", message: `Kriterium doppelt: ${c.id}`, path: ["criteria"] });
      seen.add(c.id);
    }
  });

export type CriterionResult = z.infer<typeof CriterionResult>;
export type CriticalFlag = z.infer<typeof CriticalFlag>;
export type GradeFile = z.infer<typeof GradeFile>;
