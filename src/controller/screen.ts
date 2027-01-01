import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { CriterionResult, CriticalFlag, FxRate, HumanReview, RoutePrice, TaskEntry, TrialStatus } from "../../contracts/index.ts";
import { CONTINUATION_MARGIN_TOKENS } from "../accounting/incremental-estimate.ts";
import { Ledger, OUTPUT_OVERRUN_REASON } from "../accounting/ledger.ts";
import { JUDGE_TOKENIZER_FACTORS, judgeTokenizerFactor } from "../accounting/tokenizer-factors.ts";
import { checkGenerations, type GenerationCheckResult } from "../accounting/generation-check.ts";
import { reconcileWithBackoff } from "../accounting/reconcile.ts";
import { judgeWorstCaseUsd, planScreen, type ScreenPlan } from "../budget/preflight.ts";
import type { JudgedScore } from "../grading/aggregate.ts";
import { guardSummary } from "../grading/artifact-guard.ts";
import { tasksNeedingExecution } from "../grading/suite-grader.ts";
import { type JudgePanel, type JudgeVoteResult, MAX_JUDGE_ATTEMPTS } from "../grading/judge.ts";
import type { TrialLimitStatus } from "../pi/limit-notice.ts";
import { piMaxTokensPerRequest } from "../pi/trial-session.ts";
import { PROVISIONAL_TOKENIZER_FACTOR, type ResolvedProfile } from "../profile/load.ts";
import { DEFAULT_REASONING_SHARE } from "../proxy/params.ts";
import { ModelProxy } from "../proxy/server.ts";
import { loadSettlements } from "../accounting/settlement-files.ts";
import { writeRunReport } from "../reporting/bundle.ts";
import { buildReport, type RunManifest } from "../reporting/report.ts";
import { buildReviewList, loadHumanReviews } from "../reporting/review.ts";
import type { ResolvedGraderImage } from "../sandbox/grader-images.ts";
import { backupStamp } from "../util/backup-stamp.ts";
import { ProxyJudgePanel } from "./judge-panel.ts";
import { isEvaluated, isTaskLimit, isTimeLimit } from "./limit-stop.ts";
import { compareConditions, forecastContinuation, orphanRecord, profileSha256, type RunInfo, activeMs, screenBlockers, VERIFY_ROUNDS, verifyTrialId } from "./verify.ts";
import type { LoadedSuite } from "../suite/load.ts";
import type { ReasoningRoute } from "../provider/openrouter-models.ts";

/**
 * Teststeuerung für einen Screen (Konzept 3.2, 7.4, 9): Vorprüfung, serielle Trials über
 * Adapter je Ausführungsweg, Bewertung, Nachführung und Offline-Bericht. Ein Laufplan,
 * ein Budgetwächter (der Proxy), ein Kostenbuch.
 */

export type Runtime = TaskEntry["runtime"];

export interface TrialContext {
  task: TaskEntry;
  suiteDir: string;
  runId: string;
  trialId: string;
  /** Modell-ID aus dem Profil; der Proxy erzwingt sie ohnehin, Adapter reichen sie nur durch (z. B. n8n-Payload). */
  model: string;
  /** Vom Controller angelegtes, leeres Verzeichnis für Arbeitsstand und Endartefakte. */
  workDir: string;
  proxyBaseUrl: string;
  /** Lokale Zugangsdaten, an genau diesen Trial gebunden; kein echter Providerschlüssel. */
  token: string;
  /** Höchstwert je Modellaufruf, liegt unter dem Outputrahmen des Trials (SPEC 6). */
  maxOutputTokensPerRequest: number;
  thinking: { mode: "standard" | "off"; effort?: string };
  /** Löst bei Ablauf der Trial- oder Experimentdeadline aus. */
  signal: AbortSignal;
  /** Code des letzten kontrollierten Proxy-Stopps (403) dieses Trials, sonst null; für Clients ohne Fehlerkörper (n8n). */
  lastProxyStop(): string | null;
  /**
   * Laufender Stand gegen die Grenzen des Versuchs aus dem Kostenbuch (v0.4.0, Konzept 7.2); Pi-Wege hängen ihn an
   * jedes Werkzeugergebnis. null, wenn der Trial nicht im Kostenbuch steht.
   */
  limitStatus?(): TrialLimitStatus | null;
  /**
   * Merkmale der letzten Modellantwort dieses Trials aus dem Kostenbuch (v0.4.0): Stufe, Antwortende, Inhalt.
   * Der n8n-Adapter leitet daraus ab, ob der Ablauf an einer Stufe ohne Inhalt endete (Konzept 4.1 A1).
   */
  lastResponse?(): { stage_id: string | null; finish_reason: string | null; has_content: boolean | null; has_tool_call: boolean | null; settled: boolean } | null;
  /** Diagnosewerte für den Ergebnisdatensatz (z. B. freigegebene Werkzeuge); unabhängig vom Ausgang des Trials. */
  reportDiagnostics?(d: TrialDiagnostics): void;
}

/** Diagnosewerte je Trial im Ergebnisdatensatz (Konzept 8.3); ohne Einfluss auf Status oder Bewertung. */
export interface TrialDiagnostics {
  /** Werkzeuge, die Pi tatsächlich registriert hat (C.4/R1) */
  tools?: string[];
  /** A7: Aufrufe des Validatorwerkzeugs (inklusive abgelehnter) und davon ausgeführte Importe (Konzept 8.3, Abnahmetest 28) */
  validator_calls?: number;
  validator_imports?: number;
  /** A7: Kurzfassung der Ausführungsphase (Einzelheiten in _execution/run.json) */
  execution?: { cases: number; done: number; import: string; webhook_registered: boolean; run_ms: number };
  /** A1 (v0.4.0): Stufe, an der der Ablauf ohne verwertbaren Inhalt endete; `length` = am Höchstwert je Antwort, `empty` = leere Antwort */
  stage_stop?: { stage_id: string | null; cause: "length" | "empty" };
  /** Funde des Arbeitsordner-Schutzes vor der Bewertung (v0.4.0, Konzept 6.4): Anzahl entfernter und verbliebener Einträge */
  guard?: { removed: number; left: number };
  /** Der Versuch endete an einem Aufgabenlimit und fällt unter die Regel „Limit erreicht“ (v0.4.0, Konzept 6.3) */
  limit_reached?: true;
}


export type AdapterOutcome =
  // note: Vermerk des Adapters, der vor der Begründung der Bewertung steht (v0.4.0, z. B. A1 „Stufe ohne Inhalt“ bei leerer Antwort)
  | { kind: "completed"; note?: string }
  // Der Adapter hat eine Ablehnung des Proxys wegen einer Trialgrenze gesehen
  | { kind: "limit_stopped"; reason: string }
  | { kind: "infra_error"; reason: string };

export interface TaskAdapter {
  run(ctx: TrialContext): Promise<AdapterOutcome>;
}

/** pass = null: Bestehensentscheidung offen (Grader fehlt, Urteil prüfbedürftig). */
export interface GradeResult {
  pass: boolean | null;
  detail?: string;
  /** Punktesumme und Bestehensregel (Konzept 6); fehlt bei Gradern ohne Rubrik */
  score?: {
    total: number;
    max_points: number;
    pass_threshold: number;
    open_criteria: string[];
    unaccounted_points: number;
    critical: Array<{ id: string; source: "deterministic" | "judge" }>;
  };
  /** Einzelkriterien und kritische Flags für den Ergebnisdatensatz (Konzept 8, Ergebnisdatensatz) */
  criteria?: CriterionResult[];
  critical_flags?: CriticalFlag[];
  /** Judge-Bewertung (Konzept 6.2): beide Stimmen roh, Zusammenführung, Prüfstatus, Paar- und Promptversion */
  judging?: JudgingRecord;
}

export interface JudgingRecord {
  pair_id: string | null;
  pair_version: string | null;
  /** Prüfsummen der Judgeprompts in Manifest-Reihenfolge = Promptversionen */
  prompt_sha256: string[];
  /** Grund, warum keine Judges aufgerufen wurden (z. B. Ergebnis steht deterministisch fest) */
  skipped: string | null;
  votes: JudgeVoteResult[];
  result: JudgedScore;
}

export interface Grader {
  /** deadlineMs: globale Deadline des Experiments; Grader-Zeitlimits enden spätestens dort (Konzept 8.1) */
  grade(input: { task: TaskEntry; suiteDir: string; workDir: string; deadlineMs?: number; trialId?: string; judges?: JudgePanel }): Promise<GradeResult>;
}

/**
 * Ergebnis eines Versuchs. Ab v0.4.0 trägt auch ein Versuch mit `limit_stopped` eine Bewertung (`grade`), wenn er an
 * einem Aufgabenlimit endete (Konzept 6.3): Der Status bleibt „Limit erreicht“, die Punkte stehen daneben.
 */
export interface TrialRecord {
  task_id: string;
  /** Titel und Berichtsbereich aus dem Manifest (Konzept 11.1), damit eine Neuauswertung ohne Suite auskommt; fehlt in Läufen vor C.5 */
  title?: string;
  area?: TaskEntry["area"];
  trial_id: string | null;
  status: TrialStatus;
  reason: string | null;
  started_at: string | null;
  finished_at: string | null;
  elapsed_ms: number | null;
  grade: GradeResult | null;
  diagnostics?: TrialDiagnostics;
}

export interface ScreenResult {
  experiment_id: string;
  run_id: string;
  out_dir: string;
  /** Gestartet wurde nur, wenn Vorprüfung und Adapterprüfung bestanden sind. */
  started: boolean;
  stop_reason: string | null;
  plan: ScreenPlan;
  coverage: { planned: number; started: number; completed: number; passed: number };
  /** Stichprobenabgleich gegen /generation (SPEC 10); Einzelheiten in generation-check.json. null: nicht gelaufen */
  generation_check: Omit<GenerationCheckResult, "rows"> | null;
  /** Im Verify alle Trials des Experiments (Screen, frühere und dieser Lauf), sonst die des Screens */
  trials: TrialRecord[];
  /** Verify-Fortsetzung (v0.3.0): Screenbezug, gemeinsames Kostenbuch, in diesem Lauf ausgeführte Trials */
  verify?: { screen_run_id: string; ledger_path: string; executed_trial_ids: string[] };
}

export interface ScreenOptions {
  profile: ResolvedProfile;
  suite: LoadedSuite;
  suiteDir: string;
  price: RoutePrice | null;
  fx: FxRate | null;
  /** Echter Providerschlüssel; bleibt im Proxy. */
  apiKey: string;
  upstreamBaseUrl: string;
  adapters: Partial<Record<Runtime, TaskAdapter>>;
  /** Ohne Grader bleibt die Bestehensentscheidung offen (`pending_review`). */
  graders?: Partial<Record<string, Grader>>;
  /** Zusätzlich geplante Judge- und Setupkosten; der Worst Case der Judges aus dem Manifest kommt von selbst hinzu. */
  planned: { judge_eur: number; setup_eur: number };
  /** Tarife der Judges je judge_id; Pflicht, sobald eine gewählte Aufgabe einen Judge-Grader hat. */
  judgePrices?: Record<string, RoutePrice>;
  /** Reasoning-Steuerung der Kandidatenroute aus /models (Befund C.6); ohne Angabe `unknown`, Deckel als Budget. */
  reasoningRoute?: ReasoningRoute;
  /** Tokenizer-Faktoren je Judge-Modell; Standard: Runner-Tabelle. Judge ohne Eintrag: vorläufig 1,5. */
  judgeTokenizerFactors?: { version: string; factors: Readonly<Record<string, number>> };
  outRoot: string;
  /** Runnerstand; grader_images aus der Startprüfung (C.4/R2) */
  runner: { version: string; commit: string; grader_images?: ResolvedGraderImage[] };
  taskIds?: string[];
  experimentId?: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Wartezeit der Nachführung; in Tests ersetzt. */
  reconcileSleep?: (ms: number) => Promise<void>;
  /** Stichprobenabgleich gegen /generation nach dem Lauf; Standard an (SPEC 10). */
  generationCheck?: boolean;
  /**
   * Verify-Fortsetzung (v0.3.0, Konzept 3.2, 7.4): Screen und frühere Verify-Läufe desselben Experiments.
   * Ohne Angabe läuft ein Screen. Der Verify schreibt in das Kostenbuch des Screens (Sicherung vorher).
   */
  verify?: { screen: RunInfo; priorVerifies: RunInfo[] };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Menschliche Prüfungen mehrerer Laufordner eines Experiments; spätere Ordner gehen vor. */
export async function mergedReviews(dirs: string[]): Promise<Map<string, HumanReview>> {
  const out = new Map<string, HumanReview>();
  for (const d of dirs) for (const [k, v] of await loadHumanReviews(d)) out.set(k, v);
  return out;
}

/** Fundstelle der Schätzregel im Konzept, für Manifest und Bericht (v0.2.0) */
export const ESTIMATE_RULE = "Konzept 1.5, 7.4 Punkt 2";

export async function runScreen(opts: ScreenOptions): Promise<ScreenResult> {
  const now = opts.now ?? Date.now;
  const { profile } = opts.profile;
  const startMs = now();
  const stamp = iso(startMs).replace(/[:.]/g, "-");
  const verify = opts.verify;
  const preset = verify ? "verify" : profile.experiment.preset;
  const experimentId = verify ? verify.screen.results.experiment_id : (opts.experimentId ?? `exp-${profile.profile_id}-${stamp}`);
  const runId = `${verify ? "verify" : "screen"}-${stamp}`;
  const outDir = join(opts.outRoot, runId);
  // Verify: gemeinsames Kostenbuch im Screen-Ordner (Entscheidung Tobias 2026-12-23), sonst eigenes
  const ledgerPath = verify ? join(verify.screen.dir, "ledger.sqlite") : join(outDir, "ledger.sqlite");
  await mkdir(outDir, { recursive: true });

  const allTasks = opts.suite.manifest.tasks;
  const unknown = (opts.taskIds ?? []).filter((id) => !allTasks.some((t) => t.task_id === id));
  const tasks = opts.taskIds ? allTasks.filter((t) => opts.taskIds!.includes(t.task_id)) : allTasks;
  const pair = opts.suite.manifest.judges;
  const judgedTasks = tasks.filter((t) => t.graders.some((g) => g.kind === "judge"));
  const judgePrices = opts.judgePrices ?? {};
  const judgeTable = opts.judgeTokenizerFactors ?? JUDGE_TOKENIZER_FACTORS;
  const judgeFactor = (model: string) => judgeTokenizerFactor(model, PROVISIONAL_TOKENIZER_FACTOR, judgeTable.factors);
  const judgeCost = judgeWorstCaseUsd(tasks, pair, judgePrices, MAX_JUDGE_ATTEMPTS);
  const judgeEur = opts.fx ? judgeCost.usd * opts.fx.eur_per_usd : 0;
  const plan = planScreen(tasks, opts.price, opts.fx, profile.budget, { judge_eur: opts.planned.judge_eur + judgeEur, setup_eur: opts.planned.setup_eur });

  // Gründe, vor jedem Kandidatenrequest nicht zu starten (Konzept 7.4, 9, 12.3); im Verify gilt statt der
  // Worst-Case-Hülle die Fortsetzungsregel (Konzept 7.4 „Vor der Verify-Fortsetzung“)
  const blockers = verify ? [] : [...plan.reasons];
  if (judgedTasks.length && pair) {
    // Konzept 6.1: dasselbe Paar für alle Kandidaten; ist ein Kandidat selbst ein Judge-Modell, braucht die Gruppe ein anderes Paar
    if (profile.evaluation.judge_pair !== pair.pair_id) blockers.push(`Profil verlangt Judge-Paar ${profile.evaluation.judge_pair}, Suite liefert ${pair.pair_id}`);
    const same = pair.judges.filter((j) => j.model === profile.model.id).map((j) => j.judge_id);
    if (same.length) blockers.push(`Kandidat ist selbst Judge-Modell (${same.join(", ")}); für die Vergleichsgruppe ein anderes Paar festlegen`);
    if (judgeCost.missing_prices.length) blockers.push(`kein Tarif für Judge ${judgeCost.missing_prices.join(", ")}`);
  }
  if (!verify && profile.experiment.preset !== "screen") blockers.push(`Preset ${profile.experiment.preset} braucht eine Fortsetzung mit --preset verify --experiment <id>`);
  if (verify && opts.taskIds) blockers.push("Verify setzt alle Aufgaben fort; --task ist nicht zulässig");
  if (unknown.length) blockers.push(`unbekannte Aufgaben: ${unknown.join(", ")}`);
  if (tasks.length === 0) blockers.push("keine Aufgabe ausgewählt");
  for (const t of tasks) if (!opts.adapters[t.runtime]) blockers.push(`${t.task_id}: kein Adapter für Ausführungsweg ${t.runtime}`);

  const blank = (t: TaskEntry): TrialRecord => ({
    task_id: t.task_id, title: t.title, area: t.area, trial_id: null, status: "not_run", reason: null, started_at: null, finished_at: null, elapsed_ms: null, grade: null,
  });
  // Auszuführende Trials; im Verify Runde 2 und 3 in der Aufgabenreihenfolge des Screens
  const runs: Array<{ task: TaskEntry; rec: TrialRecord; trialId: string | null; execute: boolean }> = [];
  const records: TrialRecord[] = [];

  const ledger = new Ledger(ledgerPath);
  let verifyInfo: NonNullable<RunManifest["verify"]> | null = null;
  if (verify) {
    const screen = verify.screen;
    records.push(...screen.results.trials);
    for (const b of screenBlockers(screen, allTasks.map((t) => t.task_id))) blockers.push(b);
    const exp = ledger.getExperiment(experimentId);
    if (!exp) blockers.push(`Experiment ${experimentId} nicht im Kostenbuch des Screens`);
    else if (opts.fx && opts.fx.eur_per_usd !== exp.eur_per_usd) blockers.push(`Kurs ${opts.fx.eur_per_usd} weicht vom gespeicherten Kurs ${exp.eur_per_usd} des Experiments ab`);
    const prior = new Map(verify.priorVerifies.flatMap((v) => v.results.trials.filter((t) => t.trial_id).map((t) => [t.trial_id!, t] as const)));
    for (const round of VERIFY_ROUNDS) {
      for (const t of tasks) {
        const id = verifyTrialId(experimentId, round, t.task_id);
        // Ein gestarteter Trial zählt und wird nicht ersetzt (Konzept 7.1); kein Duplizieren bei erneutem Aufruf
        if (ledger.getTrial(id)) {
          const rec = prior.get(id) ?? orphanRecord(blank(t), id);
          records.push(rec);
          runs.push({ task: t, rec, trialId: id, execute: false });
        } else {
          const rec = blank(t);
          records.push(rec);
          runs.push({ task: t, rec, trialId: id, execute: true });
        }
      }
    }
    if (exp && screen.manifest) {
      const cond = compareConditions(screen.manifest, buildManifest(), exp, profile.budget);
      blockers.push(...cond.blockers);
      const used = activeMs(screen) + verify.priorVerifies.reduce((s, v) => s + activeMs(v), 0);
      const forecast = forecastContinuation({
        requests: ledger.listRequests(experimentId),
        screenRunId: screen.run_id,
        screenTrials: screen.results.trials.length,
        trialsLeft: runs.filter((r) => r.execute).length,
        eurPerUsd: exp.eur_per_usd,
        budget: profile.budget,
        activeMinutesUsed: used / 60_000,
        screenActiveMinutes: activeMs(screen) / 60_000,
        totalMinutes: profile.experiment.active_deadline_total_minutes,
      });
      blockers.push(...forecast.reasons);
      verifyInfo = {
        screen_run_id: screen.run_id,
        screen_runner_version: screen.manifest.runner_version,
        screen_runner_commit: screen.manifest.runner_commit,
        ledger_path: relative(outDir, ledgerPath),
        ledger_backup: null,
        rounds: [...VERIFY_ROUNDS],
        prior_verify_runs: verify.priorVerifies.map((v) => v.run_id),
        executed_trial_ids: [],
        forecast,
        condition_warnings: cond.warnings,
      };
    }
  } else {
    for (const t of tasks) {
      const rec = blank(t);
      records.push(rec);
      runs.push({ task: t, rec, trialId: null, execute: true });
    }
  }
  let stopReason: string | null = null;
  let globalDeadline = Number.POSITIVE_INFINITY;
  let generationCheck: ScreenResult["generation_check"] = null;
  try {
    if (blockers.length) {
      stopReason = `nicht gestartet: ${blockers.join("; ")}`;
      for (const r of runs) if (r.execute) r.rec.reason = stopReason;
      return await finish();
    }
    if (verifyInfo) {
      // Sicherung des gemeinsamen Kostenbuchs vor der ersten Buchung des Verify (Projektregel *.bak.YYYYMMDD-HHMMSS)
      const backup = `${ledgerPath}.bak.${backupStamp(startMs)}`;
      ledger.backupTo(backup);
      verifyInfo.ledger_backup = relative(outDir, backup);
    }

    ledger.ensureExperiment({
      experiment_id: experimentId,
      budget_eur: { candidate: profile.budget.candidate_max, judge: profile.budget.judge_max, setup: profile.budget.setup_max, max_total: profile.budget.max_total },
      eur_per_usd: opts.fx!.eur_per_usd,
      fx_source: opts.fx!.source,
    });
    const thinking = { mode: profile.model.thinking, ...(profile.model.thinking_effort ? { effort: profile.model.thinking_effort } : {}) };
    const proxy = new ModelProxy({
      ledger,
      upstream: { baseUrl: opts.upstreamBaseUrl, apiKey: opts.apiKey, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
      price: opts.price!,
      tokenizerFactor: opts.profile.tokenizerFactor,
      tokenizerOffset: opts.profile.tokenizerOffset,
      outputReserveTokens: opts.profile.outputReserveTokens,
      thinking,
      now,
    });
    const proxyUrl = await proxy.listen();
    // Verify: verbleibende aktive Zeit aus 240 Minuten minus bisher verbrauchte (Konzept 7.4 Punkt 4)
    const experimentDeadline = verifyInfo
      ? startMs + verifyInfo.forecast.active_minutes_left * 60_000
      : startMs + profile.experiment.active_deadline_screen_minutes * 60_000;
    globalDeadline = verifyInfo ? experimentDeadline : startMs + profile.experiment.active_deadline_total_minutes * 60_000;
    const judgePanel = judgedTasks.length
      ? new ProxyJudgePanel({ ledger, proxy, proxyUrl, experimentId, runId, prices: judgePrices, deadlineMs: globalDeadline, tokenizerFactor: (m) => judgeFactor(m).factor, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) })
      : undefined;

    try {
      // Seriell: Teil der Kostenkontrolle (concurrency 1)
      for (const { task, rec, trialId, execute } of runs) {
        if (!execute) continue;
        const halted = ledger.getExperiment(experimentId)!.halted_reason;
        if (halted) {
          stopReason ??= `Experiment gestoppt: ${halted}`;
          rec.reason = stopReason;
          continue;
        }
        const t0 = now();
        if (t0 >= experimentDeadline) {
          stopReason ??= verifyInfo ? "aktive Experiment-Deadline erreicht" : "aktive Screen-Deadline erreicht";
          rec.reason = stopReason;
          continue;
        }
        const taskDeadline = t0 + task.limits.max_minutes * 60_000;
        await runTrial(task, rec, trialId ?? `${runId}-${task.task_id}`, proxy, proxyUrl, Math.min(taskDeadline, experimentDeadline), thinking, judgePanel, experimentDeadline < taskDeadline);
        if (verifyInfo && rec.trial_id) verifyInfo.executed_trial_ids.push(rec.trial_id);
      }
      // Stopp im letzten Trial: Grund trotzdem im Ergebnis nennen
      const end = ledger.getExperiment(experimentId)!;
      if (end.halted_kind === "provider") stopReason ??= `Experiment gestoppt: ${end.halted_reason}`;
    } finally {
      await proxy.close();
    }

    // Offene Requests begrenzt nachführen; erzeugt keine neue Modellantwort
    const judgeByModel = new Map((pair?.judges ?? []).filter((j) => judgePrices[j.judge_id]).map((j) => [j.model, judgePrices[j.judge_id]!]));
    const priceFor = (model: string) => (model === profile.model.id ? opts.price! : (judgeByModel.get(model) ?? opts.price!));
    await reconcileWithBackoff(ledger, experimentId, { baseUrl: opts.upstreamBaseUrl, apiKey: opts.apiKey, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) }, priceFor, {
      ...(opts.reconcileSleep ? { sleep: opts.reconcileSleep } : {}),
      now,
    });
    // Nur lesender Abgleich; ein Fehler hier ändert kein Trialergebnis
    if (opts.generationCheck !== false) {
      try {
        const check = await checkGenerations(ledger, experimentId, { baseUrl: opts.upstreamBaseUrl, apiKey: opts.apiKey, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) }, {
          ...(opts.reconcileSleep ? { sleep: opts.reconcileSleep } : {}),
        });
        await writeFile(join(outDir, "generation-check.json"), `${JSON.stringify(check, null, 2)}\n`);
        const { rows: _rows, ...summary } = check;
        generationCheck = summary;
      } catch (e) {
        await writeFile(join(outDir, "generation-check.json"), `${JSON.stringify({ error: (e as Error).message }, null, 2)}\n`);
      }
    }
    return await finish();
  } finally {
    ledger.close();
  }

  async function runTrial(task: TaskEntry, rec: TrialRecord, trialId: string, proxy: ModelProxy, proxyUrl: string, deadlineMs: number, thinking: TrialContext["thinking"], judges: JudgePanel | undefined, cutByExperiment = false): Promise<void> {
    const workDir = join(outDir, "trials", trialId, "work");
    await mkdir(workDir, { recursive: true });
    ledger.registerTrial({
      trial_id: trialId,
      experiment_id: experimentId,
      run_id: runId,
      task_id: task.task_id,
      role: "candidate",
      model: profile.model.id,
      max_requests: task.limits.max_requests,
      max_input_tokens: task.limits.max_input_tokens,
      max_output_tokens: task.limits.max_output_tokens,
      deadline_ms: deadlineMs,
    });
    const token = proxy.issueCredential(trialId, {
      reasoningShare: task.limits.max_reasoning_share ?? DEFAULT_REASONING_SHARE,
      ...(opts.reasoningRoute ? { reasoningRoute: opts.reasoningRoute } : {}),
      ...(profile.model.provider_order ? { providerOrder: profile.model.provider_order } : {}),
    });
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("Trial-Deadline erreicht")), Math.max(0, deadlineMs - now()));
    const t0 = now();
    rec.trial_id = trialId;
    rec.started_at = iso(t0);
    let outcome: AdapterOutcome;
    try {
      outcome = await opts.adapters[task.runtime]!.run({
        task,
        suiteDir: opts.suiteDir,
        runId,
        trialId,
        model: profile.model.id,
        workDir,
        proxyBaseUrl: proxyUrl,
        token,
        maxOutputTokensPerRequest: piMaxTokensPerRequest(task.limits.max_output_tokens, task.limits.max_output_tokens_per_request),
        thinking,
        signal: abort.signal,
        lastProxyStop: () => proxy.lastStop(trialId),
        limitStatus: () => {
          const s = ledger.trialLimitState(trialId);
          if (!s) return null;
          // Maßgeblich ist die verbleibende Zeit bis zur Frist im Kostenbuch; verstrichen = verfügbar − verbleibend
          const total = cutByExperiment ? s.deadline_ms - t0 : task.limits.max_minutes * 60_000;
          return { requests: s.requests, input_tokens: s.input_tokens, output_tokens: s.output_tokens, time: { elapsed_ms: total - (s.deadline_ms - now()), total_ms: total } };
        },
        lastResponse: () => {
          const r = ledger.lastResponse(trialId);
          const bit = (v: number | null) => (v === null ? null : v === 1);
          return r ? { stage_id: r.stage_id, finish_reason: r.finish_reason, has_content: bit(r.response_has_content), has_tool_call: bit(r.response_has_tool_call), settled: r.status === "settled" } : null;
        },
        reportDiagnostics: (d) => {
          rec.diagnostics = { ...rec.diagnostics, ...d };
        },
      });
    } catch (e) {
      outcome = { kind: "infra_error", reason: `Adapter: ${(e as Error).message}` };
    } finally {
      clearTimeout(timer);
      // Nach Trialende kann der Agent keine weiteren Requests mehr auf diesen Trial buchen
      proxy.revokeCredential(token);
    }
    const t1 = now();
    rec.finished_at = iso(t1);
    rec.elapsed_ms = t1 - t0;

    if (abort.signal.aborted && outcome.kind === "completed") {
      outcome = { kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" };
    }
    const exp = ledger.getExperiment(experimentId)!;
    // Provider lehnt den Zugang ab: Der Arbeitsstand ist kein Modellergebnis, daher ohne Bewertung infra_error
    if (exp.halted_kind === "provider") outcome = { kind: "infra_error", reason: `Experiment gestoppt: ${exp.halted_reason}` };
    else if (exp.halted_reason && outcome.kind === "completed") outcome = { kind: "limit_stopped", reason: `Experiment gestoppt: ${exp.halted_reason}` };
    // Route hielt max_tokens nicht ein und der Trial bekam mehr Output als seine Hülle erlaubt: Abbruch ohne Bewertung (v0.1.4)
    const overrun = exp.halted_kind === "provider" ? null : ledger.trialOutputOverrun(trialId);
    if (overrun) outcome = { kind: "limit_stopped", reason: `${OUTPUT_OVERRUN_REASON}: Output ${overrun.used} von ${overrun.max} Token im Trial` };

    // v0.4.0 (Konzept 6.3, 9; Abnahmetest 47): Ein Versuch am Aufgabenlimit wird vollständig bewertet, bleibt aber
    // „Limit erreicht“. Ohne Bewertung bleiben Outputrahmenbruch, Budget- und Experimentstopp, ein Ende an der Frist
    // des Experiments statt der Aufgabe und Infrastrukturfehler.
    const limitReason =
      outcome.kind === "limit_stopped" && isTaskLimit(outcome.reason) && !(cutByExperiment && isTimeLimit(outcome.reason)) ? outcome.reason : null;
    if (outcome.kind !== "completed" && limitReason === null) {
      rec.status = outcome.kind;
      rec.reason = outcome.kind === "limit_stopped" && cutByExperiment && isTimeLimit(outcome.reason) ? `${outcome.reason} (Frist des Experiments, nicht der Aufgabe)` : outcome.reason;
      return;
    }
    if (limitReason) rec.diagnostics = { ...rec.diagnostics, limit_reached: true };
    const note = outcome.kind === "completed" ? (outcome.note ?? null) : null;
    // Ein erfolgreicher Prozess-Exit ist noch kein Bestehen (Konzept 2.1): Bewertung am Endzustand
    const grader = opts.graders?.[task.task_id];
    if (!grader) {
      rec.status = limitReason ? "limit_stopped" : "pending_review";
      rec.reason = limitReason ?? "kein Grader für diese Aufgabe";
      return;
    }
    try {
      rec.grade = await grader.grade({ task, suiteDir: opts.suiteDir, workDir, deadlineMs: globalDeadline, trialId, ...(judges ? { judges } : {}) });
      if (limitReason) {
        // Status und Grund bleiben der Limitabbruch; Punkte und kritische Fehler stehen in `grade` daneben
        rec.status = "limit_stopped";
        rec.reason = limitReason;
      } else {
        rec.status = rec.grade.pass === null ? "pending_review" : rec.grade.pass ? "passed" : "failed";
        rec.reason = [note, rec.grade.detail].filter(Boolean).join("; ") || null;
      }
    } catch (e) {
      if (limitReason) {
        rec.status = "limit_stopped";
        rec.reason = `${limitReason}; Arbeitsstand nicht bewertet (Grader-Fehler: ${(e as Error).message})`;
      } else {
        // Fehler im Grader ist kein Modellversagen: technische Ergebnisse liegen vor, Urteil offen
        rec.status = "pending_review";
        rec.reason = `${note ? `${note}; ` : ""}Grader-Fehler: ${(e as Error).message}`;
      }
    }
    const guard = await guardSummary(join(outDir, "trials", trialId, "grade"));
    if (guard) rec.diagnostics = { ...rec.diagnostics, guard };
    // Abgelehnter Zugang während der Bewertung (Judges): Urteil unvollständig, kein Modellergebnis
    const afterGrade = ledger.getExperiment(experimentId)!;
    if (afterGrade.halted_kind === "provider") {
      rec.status = "infra_error";
      rec.reason = `Experiment gestoppt: ${afterGrade.halted_reason}`;
      rec.grade = null;
    }
  }

  /** Laufstand für Bericht und Vergleich Screen → Verify (Konzept 8, 12.3) */
  function buildManifest(): RunManifest {
    return {
      runner_version: opts.runner.version,
      runner_commit: opts.runner.commit,
      ...(opts.runner.grader_images ? { grader_images: opts.runner.grader_images } : {}),
      suite: {
        suite_id: opts.suite.manifest.suite_id,
        suite_version: opts.suite.manifest.suite_version,
        package_sha256: opts.suite.packageSha256,
        provenance: opts.suite.provenance,
      },
      profile_id: profile.profile_id,
      model: profile.model.id,
      preset,
      thinking: { mode: profile.model.thinking, ...(profile.model.thinking_effort ? { effort: profile.model.thinking_effort } : {}) },
      route: { provider_order: profile.model.provider_order ?? null },
      reasoning_cap: { control: profile.model.thinking === "off" ? "off" : (opts.reasoningRoute?.control ?? "unknown") },
      tokenizer: {
        candidate: { model: profile.model.id, factor: opts.profile.tokenizerFactor, offset: opts.profile.tokenizerOffset, provisional: opts.profile.tokenizerFactorProvisional },
        judges: pair && judgedTasks.length ? [...new Set(pair.judges.map((j) => j.model))].map(judgeFactor) : [],
        judge_table_version: judgeTable.version,
        // v0.2.0: eine Regel (Konzept 1.5, 7.4 Punkt 2); die volle Schätzung wird nur noch protokolliert
        estimate_gate: "incremental",
        estimate_rule: ESTIMATE_RULE,
        continuation_margin: CONTINUATION_MARGIN_TOKENS,
      },
      output_reserve_tokens: opts.profile.outputReserveTokens,
      // v0.4.0 (Konzept 7.2, 6.3, 6.4): Limits sind den Kandidaten genannt, Versuche am Aufgabenlimit werden bewertet
      trial_limits: { disclosed: true, graded_at_limit: true },
      execution_tasks: tasksNeedingExecution(tasks),
      judges: pair && judgedTasks.length ? { pair_id: pair.pair_id, pair_version: pair.pair_version, judges: pair.judges.map((j) => ({ judge_id: j.judge_id, model: j.model })) } : null,
      price: opts.price!,
      fx: opts.fx!,
      profile_sha256: profileSha256(profile),
      ...(verifyInfo ? { verify: verifyInfo } : {}),
      generated_at: iso(now()),
    };
  }

  async function finish(): Promise<ScreenResult> {
    const result: ScreenResult = {
      experiment_id: experimentId,
      run_id: runId,
      out_dir: outDir,
      started: blockers.length === 0,
      stop_reason: stopReason,
      plan,
      coverage: {
        planned: records.length,
        started: records.filter((r) => r.trial_id !== null).length,
        completed: records.filter(isEvaluated).length,
        passed: records.filter((r) => r.status === "passed").length,
      },
      generation_check: generationCheck,
      trials: records,
      ...(verify ? { verify: { screen_run_id: verify.screen.run_id, ledger_path: relative(outDir, ledgerPath), executed_trial_ids: verifyInfo?.executed_trial_ids ?? [] } } : {}),
    };
    await writeFile(join(outDir, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
    if (result.started) {
      const manifest = buildManifest();
      const statuses = Object.fromEntries(records.filter((r) => r.trial_id).map((r) => [r.trial_id!, r.status]));
      // Prüfliste (Konzept 6.2): abweichende Urteile, kritische Flags, Grenzfälle; ohne Modellaufruf
      // Verify: menschliche Prüfungen aus Screen- und früheren Verify-Ordnern gelten weiter (reviews/<trial_id>.json)
      const humanReviews = verify ? await mergedReviews([verify.screen.dir, ...verify.priorVerifies.map((v) => v.dir), outDir]) : undefined;
      const review = buildReviewList(records, { current: pair ? { pair_id: pair.pair_id, pair_version: pair.pair_version, prompt_sha256: pair.judges.map((j) => j.prompt.sha256) } : null, ...(humanReviews ? { humanReviews } : {}) });
      // Screen: nur der eigene Lauf; Verify: ganzes Experiment. Prüfungen gelten für alle Zählungen (v0.3.2)
      const reasons = Object.fromEntries(records.filter((r) => r.trial_id).map((r) => [r.trial_id!, r.reason]));
      const report = buildReport(ledger, experimentId, manifest, statuses, { review, reasons, ...(verify ? {} : { run: { run_id: runId, stop_reason: stopReason } }) });
      // Pflichtausgabe (Konzept 11.4, Abnahmetest 15): Tabellen, Diagramme, report.html, publication.json
      const settlements = await loadSettlements(dirname(ledgerPath));
      await writeRunReport({ outDir, result, report, review, settlements, renderer: { version: opts.runner.version, commit: opts.runner.commit } });
    }
    return result;
  }
}
