import { z } from "zod";
import { TaskId } from "./common.ts";
import { CriterionId } from "./grade.ts";

/**
 * Verträge der Judge-Bewertung (Etappe C.1, Konzept 6.1–6.2).
 *
 * - `judge-input.json` schreibt das Judge-Grader-Skript der Suite (im Container ohne Netz, ohne Modellaufruf):
 *   Es wählt aus dem Endzustand aus, was die Judges sehen. Der Runner bleibt aufgabenneutral.
 * - Die Judge-Antwort (`JudgeVote`) prüft der Runner gegen die angefragten Kriterien.
 * - Menschliche Prüfungen (`HumanReview`) liegen getrennt und überschreiben keine Judgewerte.
 */

export const JUDGE_INPUT_FILE = "judge-input.json";

export const JudgeMaterial = z.object({
  // Kurzer Name des Blocks, z. B. "Artikel" oder "Belegmatrix"; wird im Prompt als Überschrift gezeigt
  label: z.string().min(1).max(80),
  text: z.string(),
});

export const JudgeInput = z.object({
  judge_input_version: z.literal(1),
  task_id: TaskId,
  // Prüfmaterial in fester Reihenfolge; der Runner bettet es als Material ein, nicht als Anweisung
  material: z.array(JudgeMaterial).min(1),
});

/** Antwort eines Judges auf den gebündelten Auftrag (Konzept 6.1: Begründungen nennen konkrete Belegstellen). */
export const JudgeVote = z
  .object({
    criteria: z.array(
      z.object({
        id: CriterionId,
        points: z.union([z.literal(0), z.literal(1), z.literal(2)]),
        // Wörtliche oder genau verortete Belegstelle aus dem Material
        evidence: z.string().trim().min(1),
        reason: z.string(),
      }),
    ),
    critical_flags: z.array(
      z.object({
        id: z.string().min(1),
        triggered: z.boolean(),
        evidence: z.string(),
      }),
    ),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    for (const c of v.criteria) {
      if (seen.has(c.id)) ctx.addIssue({ code: "custom", message: `Kriterium doppelt: ${c.id}`, path: ["criteria"] });
      seen.add(c.id);
    }
    for (const f of v.critical_flags) {
      if (f.triggered && !f.evidence.trim()) ctx.addIssue({ code: "custom", message: `Flag ${f.id} ohne Belegstelle`, path: ["critical_flags"] });
    }
  });

/** Menschliche Prüfung eines Trials (Konzept 6.2): zusätzlich mit Herkunft, Judgewerte bleiben unverändert. */
export const HumanReview = z.object({
  review_version: z.literal(1),
  trial_id: z.string().min(1),
  reviewer: z.string().min(1),
  reviewed_at: z.iso.datetime(),
  // Endurteil je geprüftem semantischem Kriterium; nicht genannte Kriterien behalten den Mittelwert
  criteria: z.array(z.object({ id: CriterionId, points: z.union([z.literal(0), z.literal(1), z.literal(2)]), reason: z.string().min(1) })),
  // Entscheidung zu gemeldeten kritischen Fehlern: bestätigt oder verworfen
  critical_flags: z.array(z.object({ id: z.string().min(1), confirmed: z.boolean(), reason: z.string().min(1) })),
  note: z.string().optional(),
});

export type JudgeMaterial = z.infer<typeof JudgeMaterial>;
export type JudgeInput = z.infer<typeof JudgeInput>;
export type JudgeVote = z.infer<typeof JudgeVote>;
export type HumanReview = z.infer<typeof HumanReview>;
