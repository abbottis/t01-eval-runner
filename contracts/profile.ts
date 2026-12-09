import { z } from "zod";

/**
 * Modellprofil (Konzept 3.1 und 3.3). Projektschema, kein Pi- oder OpenCode-Format.
 * Schlüssel stehen nie im Profil, nur der Name der Umgebungsvariable.
 */

const Money = z.number().nonnegative();

export const ProviderConfig = z.object({
  // v0.1: nur OpenRouter
  adapter: z.literal("openrouter"),
  base_url: z.url(),
  api_key_env: z.string().regex(/^[A-Z][A-Z0-9_]*$/, "Name einer Umgebungsvariable"),
});

export const ModelConfig = z.object({
  id: z.string().regex(/^[^\s/]+\/[^\s]+$/, "Modell-ID im Format author/model"),
  // Thinking ist Standard; Non-Thinking ist ein eigenes Profil
  thinking: z.enum(["standard", "off"]),
  // Expliziter Effort, falls die Route ihn braucht; derselbe Name heißt nicht derselbe Aufwand
  thinking_effort: z.string().min(1).optional(),
  // null = vorläufig 1,5; nach Kalibrierung mindestens 1,25 (Konzept 7.4)
  tokenizer_factor: z.number().min(1.25).nullable(),
  // Fester Aufschlag in Token je Request, vor dem Vergleich mit dem nativen Zähler: Schätzung = Referenz × Faktor
  // + Aufschlag (Runner v0.1.2, Freigabe Tobias 2026-12-06 als Ergänzung zu Konzept 7.4). Für Routen, die je Request
  // eine feste Tokenmenge hinzufügen (z. B. xai: ca. 1.000). Fehlt das Feld, gilt 0 wie bis v0.1.1.
  tokenizer_offset: z.number().int().min(0).default(0),
  // Mindest-Output in Token, den der Runner je Kandidatenrequest reserviert: Reservierung mit max(max_tokens, Wert)
  // (Runner v0.1.4, Freigabe Tobias 2026-12-09). Für Routen, die max_tokens nicht einhalten, weil sie Reasoning nicht
  // einrechnen (xai: bis 32.461 Output bei 12.000 max_tokens). Wert = größter gemessener Output × 1,1. Fehlt das
  // Feld, gilt 0: Reservierung mit max_tokens wie bis v0.1.3.
  output_reserve_tokens: z.number().int().min(0).default(0),
  // Feste Providerroute ohne Fallback (Konzept 3.1, 11.x: kein modellweiter Mindestpreis); Endpunkt-Tags aus
  // /models/<id>/endpoints, z. B. ["deepseek"]. Fehlt das Feld, verteilt OpenRouter frei und der Runner rechnet
  // mit dem Preis aus /models.
  provider_order: z.array(z.string().min(1)).min(1).optional(),
});

export const ExperimentConfig = z.object({
  suite: z.string().min(1),
  suite_lock: z.string().min(1),
  runner_api: z.number().int().positive(),
  preset: z.enum(["screen", "verify"]),
  // Serielle Ausführung ist Teil der Kostenkontrolle
  concurrency: z.literal(1),
  verify_total_rounds: z.literal(3),
  verify_reuse_screen: z.literal(true),
  active_deadline_screen_minutes: z.number().positive(),
  active_deadline_total_minutes: z.number().positive(),
});

export const EvaluationConfig = z.object({
  judge_pair: z.string().min(1),
  // Exakt 1:1, kein Ersatz einer fehlenden Stimme durch 100 % (Abnahmetest 29)
  weights: z.tuple([z.literal(0.5), z.literal(0.5)]),
  apply_same_pair_to_all_candidates: z.literal(true),
});

export const BudgetConfig = z
  .object({
    currency: z.literal("EUR"),
    target_total: Money,
    max_total: Money,
    candidate_max: Money,
    judge_max: Money,
    setup_max: Money,
    reserve: Money,
    screen_plan_basis: z.literal("worst_case_envelope"),
    verify_plan_basis: z.literal("measured_screen_plus_remaining_forecast"),
    verify_remaining_safety_factor: z.number().min(1),
  })
  .superRefine((b, ctx) => {
    const parts = b.candidate_max + b.judge_max + b.setup_max + b.reserve;
    // Cent-genau vergleichen, um Gleitkommarauschen auszuschließen
    if (Math.round(parts * 100) > Math.round(b.max_total * 100)) {
      ctx.addIssue({
        code: "custom",
        message: `Teilbudgets (${parts.toFixed(2)}) überschreiten max_total (${b.max_total.toFixed(2)})`,
      });
    }
    if (b.target_total > b.max_total) {
      ctx.addIssue({ code: "custom", message: "target_total liegt über max_total" });
    }
  });

export const ReportConfig = z.object({
  formats: z.array(z.enum(["json", "csv", "markdown", "svg", "png", "html"])).min(1),
  optional_formats: z.array(z.enum(["pdf", "outlined_svg"])),
  generate_automatically: z.boolean(),
});

export const Profile = z
  .object({
    profile_id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "Kleinbuchstaben, Ziffern, Bindestrich"),
    provider: ProviderConfig,
    model: ModelConfig,
    experiment: ExperimentConfig,
    evaluation: EvaluationConfig,
    budget: BudgetConfig,
    report: ReportConfig,
  })
  .superRefine((p, ctx) => {
    if (p.experiment.active_deadline_screen_minutes > p.experiment.active_deadline_total_minutes) {
      ctx.addIssue({ code: "custom", message: "Screen-Deadline liegt über der Gesamtdeadline" });
    }
    if (p.model.thinking === "off" && p.model.thinking_effort !== undefined) {
      ctx.addIssue({ code: "custom", message: "thinking_effort ist bei thinking: off nicht zulässig" });
    }
  });

export type Profile = z.infer<typeof Profile>;
