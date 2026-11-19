import { z } from "zod";

/**
 * A7-Ausführungsphase (C.4/R3b, Runner-Vertrag C.4 mit Ergänzungen R3; mit dem Suite-Thread abgestimmt).
 *
 * - `cases.json` (Suite → Runner): je Fall nur die Felder, die der Runner liest; alle weiteren gehören dem Grader.
 * - `run.json` (Runner → Grader, unter `/artifacts/_execution/run.json`): Ablauf der Bewertungsinstanz.
 */

export const N8nCase = z
  .object({
    case_id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "case_id: Kleinbuchstaben, Ziffern, Bindestrich"),
    payload: z.unknown(),
    timeout_seconds: z.number().positive().max(240),
  })
  .passthrough();

export const N8nCases = z
  .object({
    cases_version: z.literal(1),
    cases: z.array(N8nCase).min(1),
  })
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    for (const x of c.cases) {
      if (seen.has(x.case_id)) ctx.addIssue({ code: "custom", message: `case_id doppelt: ${x.case_id}`, path: ["cases"] });
      seen.add(x.case_id);
    }
  });

const StepStatus = z.object({
  status: z.enum(["ok", "failed", "skipped"]),
  message: z.string().nullable(),
});

export const N8nCaseRecord = z.object({
  case_id: z.string(),
  // done: HTTP-Antwort erhalten (jeder Status); timeout: Fallzeit überschritten; error: keine Antwort; not_run: nicht ausgeführt
  status: z.enum(["done", "timeout", "error", "not_run"]),
  http_status: z.number().int().nullable(),
  // Content-Type der Webhook-Antwort
  content_type: z.string().nullable(),
  duration_ms: z.number().int().nonnegative().nullable(),
  // Antworttext, höchstens 4000 Zeichen
  response: z.string().nullable(),
});

export const N8nExecutionRun = z.object({
  run_version: z.literal(1),
  n8n_image: z.string(),
  // ein vom Kandidaten angelegtes _execution/ wurde vor der Ausführung entfernt
  preexisting_execution_removed: z.boolean(),
  artifact: z.object({
    path: z.string(),
    present: z.boolean(),
    sha256: z.string().nullable(),
    problem: z.string().nullable(),
  }),
  placeholder_present: z.boolean(),
  import: StepStatus,
  publish: StepStatus,
  start: StepStatus,
  webhook: z.object({
    path: z.string().nullable(),
    registered: z.boolean(),
    problem: z.string().nullable(),
  }),
  // immer alle Fälle aus cases.json in deren Reihenfolge; nicht ausgeführte mit not_run
  cases: z.array(N8nCaseRecord),
  run_ms: z.number().int().nonnegative(),
  n8n_log_tail: z.string().nullable(),
  // gesetzt, wenn die Runner-Umgebung versagt hat (Trial endet mit infra_error, keine Bewertung)
  infra_error: z.string().nullable(),
});

export type N8nCases = z.infer<typeof N8nCases>;
export type N8nCaseRecord = z.infer<typeof N8nCaseRecord>;
export type N8nExecutionRun = z.infer<typeof N8nExecutionRun>;
