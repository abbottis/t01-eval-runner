import { z } from "zod";
import { RelPath, RUNNER_API_EXECUTION, Sha256, TaskId } from "./common.ts";
import { CriterionId } from "./grade.ts";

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

/**
 * Ausführungsschritt vor einem Prüfer (v0.4.0, Schnittstelle 2; Konzept 6.4 und 12.3): Muss Code des Kandidaten zur
 * Bewertung laufen, geschieht das hier und nicht im Prüfer. Der Runner startet `entrypoint` in einem eigenen
 * Container ohne Netz. Sichtbar sind dort nur der Arbeitsordner des Versuchs (/work, schreibgeschützt) und Kopien
 * genau der hier gelisteten Suite-Dateien (/harness/<Pfad>, schreibgeschützt); Sollwerte, Referenzlösungen und die
 * übrige Suite fehlen. Aufruf:
 *   node /harness/<entrypoint> --task <task_id> --work /work --harness /harness --out /out/observations.json
 * Der Schritt schreibt seine Beobachtungen nach /out. Der Prüfer bekommt danach zusätzlich
 *   --observations /observations/observations.json
 * und findet daneben `execution.json` des Runners (Exit-Code, Zeitlimit, Dauer). Endet der Schritt mit Fehler oder
 * am Zeitlimit, läuft der Prüfer trotzdem und entscheidet anhand dieser Angaben.
 * Die Suite prüft in ihren eigenen Tests, dass die gelisteten Dateien keine Sollwerte enthalten.
 */
export const GraderExecution = z
  .object({
    // Programm der Suite für den Ausführungscontainer; wird wie die Dateien unter `files` nach /harness kopiert
    entrypoint: RelPath,
    // Weitere Suite-Dateien, die der Schritt sehen darf (etwa Prüfeingaben); einzelne Dateien, keine Ordner
    files: z.array(RelPath),
    // Höchstlaufzeit des Schritts; der Runner kürzt sie auf die verbleibende globale Deadline
    timeout_seconds: z.number().int().positive(),
    // Laufzeitimage; fehlt der Wert, gilt das Image des Prüfers
    image: z.enum(["node", "browser"]).optional(),
  })
  .refine((e) => new Set([e.entrypoint, ...e.files]).size === e.files.length + 1, { message: "Datei doppelt gelistet", path: ["files"] });

export const GraderRef = z
  .object({
    kind: z.enum(["deterministic", "judge"]),
    entrypoint: RelPath,
    // Höchstlaufzeit des Graderprozesses; der Runner kürzt sie auf die verbleibende globale Deadline (Konzept 8.1)
    timeout_seconds: z.number().int().positive().optional(),
    // Laufzeitimage des Graders (C.4/R2): node = Node-22-Image wie A6 (Standard); browser = vom Runner gebautes Image
    // mit Node 22, Playwright, Chromium und axe-core (A5). Versionen stehen im Runner und im Ergebnismanifest.
    image: z.enum(["node", "browser"]).optional(),
    // Ausführungsschritt vor diesem Prüfer (ab Schnittstelle 2); nur für deterministische Prüfer
    execution: GraderExecution.optional(),
  })
  .refine((g) => g.kind !== "deterministic" || g.timeout_seconds !== undefined, {
    message: "deterministischer Grader braucht timeout_seconds",
    path: ["timeout_seconds"],
  })
  .refine((g) => g.kind === "deterministic" || g.execution === undefined, {
    message: "execution gilt nur für deterministische Grader",
    path: ["execution"],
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

/**
 * Kriterium mit Prüfart (Konzept 6.2: „Bewertungsanker und Prüfart stehen vorab im Taskmanifest“).
 * Die Anker selbst stehen in der Rubrik der Suite.
 */
export const CriterionSpec = z.object({
  id: CriterionId,
  // deterministic: genau ein Validator der Suite urteilt; judge: beide Judges urteilen, der Runner mittelt 1:1
  check: z.enum(["deterministic", "judge"]),
  // 0-2: binäres Kriterium, 1 ist nicht zulässig
  scale: z.enum(["0-1-2", "0-2"]),
  // 0 gegen 2 auf diesem Kriterium verlangt eine menschliche Prüfung; bei fachlich entscheidenden Kriterien Pflicht
  review_on_polar_disagreement: z.boolean(),
});

/** Grenzen je Judge-Aufruf; der Runner erlaubt höchstens zwei Aufrufe (ein Wiederholungsversuch) je Judge und Trial. */
export const JudgeLimits = z.object({
  max_input_tokens: z.number().int().positive(),
  max_output_tokens: z.number().int().positive(),
  // Reasoning-Deckel wie bei Aufgaben (SPEC, Punkt 12); fehlt er, gilt der Runner-Standard (50 %)
  max_reasoning_share: z.number().gt(0).lt(1).optional(),
});

/** Ein Judge des festen Paares (Konzept 6.1: Modell-ID, Route, Thinking, Promptversion, Temperatur im Manifest). */
export const JudgeConfig = z
  .object({
    judge_id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "Kleinbuchstaben, Ziffern, Bindestrich"),
    model: z.string().regex(/^[^\s/]+\/[^\s]+$/, "Modell-ID im Format author/model"),
    // Modellfamilie, offen gelegt; beide Judges müssen verschiedenen Familien angehören
    family: z.string().min(1),
    // Feste Providerroute ohne Fallback; fehlt sie, wählt OpenRouter die Route
    provider_order: z.array(z.string().min(1)).min(1).optional(),
    thinking: z.enum(["standard", "off"]),
    thinking_effort: z.string().min(1).optional(),
    // Soweit die Route sie unterstützt; Konzept 6.1 verlangt 0
    temperature: z.number().min(0).max(2).optional(),
    // Systemprompt des Judges; die Prüfsumme ist zugleich die Promptversion
    prompt: FileRef,
    limits: JudgeLimits,
  })
  .refine((j) => j.thinking !== "off" || j.thinking_effort === undefined, { message: "thinking_effort ist bei thinking: off nicht zulässig", path: ["thinking_effort"] });

export const JudgePair = z
  .object({
    pair_id: z.string().min(1),
    // Ein Paar- oder Promptwechsel ist eine neue Graderversion (Konzept 6.1)
    pair_version: z.string().min(1),
    judges: z.tuple([JudgeConfig, JudgeConfig]),
  })
  .superRefine((p, ctx) => {
    const [a, b] = p.judges;
    if (a.judge_id === b.judge_id) ctx.addIssue({ code: "custom", message: "judge_id doppelt", path: ["judges"] });
    if (a.model === b.model) ctx.addIssue({ code: "custom", message: "beide Judges nutzen dasselbe Modell", path: ["judges"] });
    if (a.family.toLowerCase() === b.family.toLowerCase()) ctx.addIssue({ code: "custom", message: "beide Judges gehören derselben Familie an", path: ["judges"] });
  });

/**
 * A7 (runtime `pi_n8n`, C.4/R3, Runner-Vertrag C.4): Bau eines n8n-Workflows durch Pi mit Validatorwerkzeug,
 * danach Ausführung in einer frischen Bewertungsinstanz mit dem Fixtureserver der Suite.
 */
export const N8nBuild = z
  .object({
    // Vom Kandidaten erzeugte Workflow-Datei im Arbeitsordner (relativ zu /work)
    artifact: RelPath,
    // Erlaubte Node-Typen ({"allowlist_version":1,"nodes":[…]}); der Validator meldet andere als Befund
    allowlist: FileRef,
    // Höchstzahl Validatoraufrufe je Trial (Konzept 4.1 A7, Abnahmetest 28: höchstens 5)
    validator_max_calls: z.number().int().min(1).max(5),
    // Bauphase einschließlich Validatoraufrufen und Ausführungsphase (Konzept 7.2: 6 + 4 von 10 Minuten)
    build_minutes: z.number().positive(),
    run_minutes: z.number().positive(),
    placeholders: z.object({
      // Wird in der Bewertungsinstanz textuell durch die URL des Fixtureservers ersetzt
      base_url: z.string().regex(/^__T01_[A-Z0-9_]+__$/, "Platzhalter im Format __T01_…__"),
      // Credential-ID/-Name (httpHeaderAuth, Authorization: Bearer <Wert je Trial>)
      credential: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "Kleinbuchstaben, Ziffern, Bindestrich"),
    }),
    fixture_server: z.object({
      entrypoint: RelPath,
      cases: FileRef,
    }),
  });

/** Erlaubte Node-Typen für A7 (`tasks/a7/allowed-nodes.json`, mit dem Suite-Thread abgestimmt): volle Typnamen, ohne typeVersion. */
export const N8nAllowlist = z.object({
  allowlist_version: z.literal(1),
  nodes: z.array(z.string().regex(/^[@a-zA-Z0-9/_-]+\.[a-zA-Z0-9_]+$/, "voller Node-Typ, z. B. n8n-nodes-base.webhook")).min(1),
});

/** Werkzeuge, die der Pi-Adapter einer Aufgabe geben kann (Konzept 4.1, z. B. A4 „Pi, begrenzte Tools“). */
export const PiToolName = z.enum(["read", "bash", "edit", "write"]);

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
  // Kriterien mit Prüfart. Pflicht, sobald die Aufgabe einen Judge-Grader hat.
  criteria: z.array(CriterionSpec).optional(),
  // Nur Pi-Wege (pi, pi_container, pi_n8n): freigegebene Werkzeuge. Pi registriert nur diese, der Rahmen-Systemprompt
  // nennt nur diese. Fehlt das Feld, gelten alle vier (Verhalten bis C.4).
  // Nur runtime pi_n8n (A7): Bau- und Ausführungsvertrag
  n8n_build: N8nBuild.optional(),
  tools: z
    .array(PiToolName)
    .min(1)
    .refine((ts) => new Set(ts).size === ts.length, { message: "Werkzeug doppelt" })
    .optional(),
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
    // Festes Judge-Paar für alle Aufgaben mit semantischen Kriterien und alle Kandidaten (Konzept 6.1)
    judges: JudgePair.optional(),
    // Kalibrierset der Judges (calibration-set v1); nur für `npm run calibrate`, nie Teil eines Screens
    calibration: FileRef.optional(),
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
      if (t.runtime === "pi_n8n" && !t.n8n_build) {
        ctx.addIssue({ code: "custom", message: `${t.task_id}: runtime pi_n8n braucht n8n_build`, path: ["tasks"] });
      }
      if (t.runtime !== "pi_n8n" && t.n8n_build) {
        ctx.addIssue({ code: "custom", message: `${t.task_id}: n8n_build gilt nur für runtime pi_n8n`, path: ["tasks"] });
      }
      if (t.n8n_build && t.n8n_build.build_minutes + t.n8n_build.run_minutes > t.limits.max_minutes) {
        ctx.addIssue({ code: "custom", message: `${t.task_id}: build_minutes + run_minutes übersteigen max_minutes`, path: ["tasks"] });
      }
      if (t.runtime === "n8n" && t.tools) {
        ctx.addIssue({ code: "custom", message: `${t.task_id}: tools gilt nur für Pi-Wege, nicht für runtime n8n`, path: ["tasks"] });
      }
      // Ein Runner mit Schnittstelle 1 kennt den Ausführungsschritt nicht und würde den Prüfer ohne Beobachtungen starten
      if (t.graders.some((g) => g.execution) && m.runner_api < RUNNER_API_EXECUTION) {
        ctx.addIssue({ code: "custom", message: `${t.task_id}: execution verlangt runner_api ${RUNNER_API_EXECUTION} oder höher`, path: ["runner_api"] });
      }
      const hasJudge = t.graders.some((g) => g.kind === "judge");
      if (t.graders.filter((g) => g.kind === "judge").length > 1) {
        ctx.addIssue({ code: "custom", message: `${t.task_id}: höchstens ein Judge-Grader je Aufgabe (ein gebündelter Auftrag, Konzept 6.1)`, path: ["tasks"] });
      }
      if (hasJudge && !m.judges) ctx.addIssue({ code: "custom", message: `${t.task_id}: Judge-Grader ohne Judge-Paar (judges)`, path: ["judges"] });
      if (hasJudge && !t.criteria) ctx.addIssue({ code: "custom", message: `${t.task_id}: Judge-Grader braucht criteria`, path: ["tasks"] });
      if (t.criteria) {
        const ids = new Set<string>();
        for (const c of t.criteria) {
          if (ids.has(c.id)) ctx.addIssue({ code: "custom", message: `${t.task_id}: Kriterium doppelt: ${c.id}`, path: ["tasks"] });
          ids.add(c.id);
        }
        if (2 * t.criteria.length !== m.scoring.max_points) {
          ctx.addIssue({ code: "custom", message: `${t.task_id}: ${t.criteria.length} Kriterien à 2 Punkte ergeben nicht max_points ${m.scoring.max_points}`, path: ["tasks"] });
        }
        const semantic = t.criteria.some((c) => c.check === "judge");
        if (semantic && !hasJudge) ctx.addIssue({ code: "custom", message: `${t.task_id}: Judge-Kriterien ohne Judge-Grader`, path: ["tasks"] });
        if (hasJudge && !semantic) ctx.addIssue({ code: "custom", message: `${t.task_id}: Judge-Grader ohne Judge-Kriterium`, path: ["tasks"] });
      }
    }
  });

export type SuiteManifest = z.infer<typeof SuiteManifest>;
export type TaskEntry = z.infer<typeof TaskEntry>;
export type GraderRef = z.infer<typeof GraderRef>;
export type GraderExecution = z.infer<typeof GraderExecution>;
export type PiToolName = z.infer<typeof PiToolName>;
export type N8nBuild = z.infer<typeof N8nBuild>;
export type N8nAllowlist = z.infer<typeof N8nAllowlist>;
export type GraderImageKind = NonNullable<GraderRef["image"]>;
export type Scoring = z.infer<typeof Scoring>;
export type CriterionSpec = z.infer<typeof CriterionSpec>;
export type JudgeConfig = z.infer<typeof JudgeConfig>;
export type JudgePair = z.infer<typeof JudgePair>;
