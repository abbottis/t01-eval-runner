import { z } from "zod";
import { RelPath, Sha256, TaskId } from "./common.ts";

/**
 * Suite-Manifest v1 (Konzept 12.3): Das einzige, was der Runner aus der Suite liest.
 * Aufgaben, Prompts und Rubriken liegen nur in der Suite; hier stehen Pfade und Prüfsummen.
 */

export const FileRef = z.object({
  path: RelPath,
  sha256: Sha256,
});

export const TaskLimits = z.object({
  max_minutes: z.number().positive(),
  // Modellaufrufe inklusive Retries; Toolausführungen zählen nicht (Konzept 7.2)
  max_requests: z.number().int().positive(),
  // Summe aller übertragenen Inputs eines Trials
  max_input_tokens: z.number().int().positive(),
  // Summe aller Outputs eines Trials einschließlich Reasoning
  max_output_tokens: z.number().int().positive(),
  // Höchstwert je Modellaufruf. Muss unter max_output_tokens liegen, damit nach einem offenen
  // 5xx-Request (volle Reservierung bleibt) ein Retry Platz hat (Runner-SPEC, Punkt 6).
  // Fehlt der Wert, nimmt der Runner einen festen Anteil des Trialrahmens; beides gilt für alle Kandidaten gleich.
  max_output_tokens_per_request: z.number().int().positive().optional(),
  // Anteil des je Request gesendeten max_tokens, den Reasoning höchstens nutzen darf (über `reasoning.max_tokens`),
  // damit für den Inhalt Platz bleibt. Fehlt der Wert, gilt der Runner-Standard (50 %); gilt für alle Kandidaten gleich.
  // Nur bei Thinking-Profilen wirksam (Runner-SPEC, Punkt 12).
  max_reasoning_share: z.number().gt(0).lt(1).optional(),
}).refine((l) => l.max_output_tokens_per_request === undefined || l.max_output_tokens_per_request < l.max_output_tokens, {
  message: "max_output_tokens_per_request muss kleiner als max_output_tokens sein",
  path: ["max_output_tokens_per_request"],
});

export const GraderRef = z
  .object({
    kind: z.enum(["deterministic", "judge"]),
    entrypoint: RelPath,
    // Höchstlaufzeit des Graderprozesses; der Runner kürzt sie auf die verbleibende globale Deadline (Konzept 8.1)
    timeout_seconds: z.number().int().positive().optional(),
  })
  .refine((g) => g.kind !== "deterministic" || g.timeout_seconds !== undefined, {
    message: "deterministischer Grader braucht timeout_seconds",
    path: ["timeout_seconds"],
  });

/**
 * Bestehensregel (Konzept 6): vorläufig mindestens 16/20 ohne bestätigten kritischen Fehler.
 * Steht versioniert in der Suite, weil sie im Pilot kalibriert und danach eingefroren wird.
 */
export const Scoring = z
  .object({
    max_points: z.number().int().positive(),
    pass_threshold: z.number().positive(),
  })
  .refine((s) => s.pass_threshold <= s.max_points, { message: "pass_threshold darf max_points nicht übersteigen", path: ["pass_threshold"] });

export const TaskEntry = z.object({
  task_id: TaskId,
  title: z.string().min(1),
  // Berichtsbereiche: A1–A4 Wissens-/Geschäftsarbeit, A5–A7 Technik/Automation
  area: z.enum(["knowledge_work", "technical"]),
  runtime: z.enum(["n8n", "pi", "pi_container", "pi_n8n"]),
  briefing: FileRef,
  inputs: z.array(FileRef),
  rubric: FileRef,
  graders: z.array(GraderRef).min(1),
  limits: TaskLimits,
  // Nur runtime n8n: fester Workflow (n8n-Export-JSON) mit genau einem Webhook-Node als Start und dem
  // Platzhalter __T01_PROXY_BASE_URL__ in den HTTP-Request-Nodes; der Runner ersetzt ihn je Trial.
  workflow: FileRef.optional(),
});

export const SuiteManifest = z
  .object({
    manifest_version: z.literal(1),
    suite_id: z.string().min(1),
    suite_version: z.string().min(1),
    // Benötigte Hauptversion der Runner-Schnittstelle
    runner_api: z.number().int().positive(),
    // Mindestens eine tatsächlich geprüfte Runner-Version (Konzept 12.3)
    tested_runner_versions: z.array(z.string().min(1)),
    scoring: Scoring,
    tasks: z.array(TaskEntry).min(1),
  })
  .superRefine((m, ctx) => {
    const seen = new Set<string>();
    for (const t of m.tasks) {
      if (seen.has(t.task_id)) {
        ctx.addIssue({ code: "custom", message: `Task-ID doppelt: ${t.task_id}`, path: ["tasks"] });
      }
      seen.add(t.task_id);
      if (t.runtime === "n8n" && !t.workflow) {
        ctx.addIssue({ code: "custom", message: `${t.task_id}: runtime n8n braucht workflow`, path: ["tasks"] });
      }
    }
  });

export type SuiteManifest = z.infer<typeof SuiteManifest>;
export type TaskEntry = z.infer<typeof TaskEntry>;
export type GraderRef = z.infer<typeof GraderRef>;
export type Scoring = z.infer<typeof Scoring>;
