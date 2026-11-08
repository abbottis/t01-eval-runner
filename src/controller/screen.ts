import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CriterionResult, CriticalFlag, FxRate, RoutePrice, TaskEntry, TrialStatus } from "../../contracts/index.ts";
import { Ledger } from "../accounting/ledger.ts";
import { checkGenerations, type GenerationCheckResult } from "../accounting/generation-check.ts";
import { reconcileWithBackoff } from "../accounting/reconcile.ts";
import { planScreen, type ScreenPlan } from "../budget/preflight.ts";
import { piMaxTokensPerRequest } from "../pi/trial-session.ts";
import type { ResolvedProfile } from "../profile/load.ts";
import { DEFAULT_REASONING_SHARE } from "../proxy/params.ts";
import { ModelProxy } from "../proxy/server.ts";
import { buildReport, type RunManifest, writeReport } from "../reporting/report.ts";
import type { LoadedSuite } from "../suite/load.ts";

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
}

export type AdapterOutcome =
  | { kind: "completed" }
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
}

export interface Grader {
  /** deadlineMs: globale Deadline des Experiments; Grader-Zeitlimits enden spätestens dort (Konzept 8.1) */
  grade(input: { task: TaskEntry; suiteDir: string; workDir: string; deadlineMs?: number }): Promise<GradeResult>;
}

export interface TrialRecord {
  task_id: string;
  trial_id: string | null;
  status: TrialStatus;
  reason: string | null;
  started_at: string | null;
  finished_at: string | null;
  elapsed_ms: number | null;
  grade: GradeResult | null;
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
  trials: TrialRecord[];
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
  /** Geplante Judge- und Setupkosten für die Startregel. */
  planned: { judge_eur: number; setup_eur: number };
  outRoot: string;
  runner: { version: string; commit: string };
  taskIds?: string[];
  experimentId?: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Wartezeit der Nachführung; in Tests ersetzt. */
  reconcileSleep?: (ms: number) => Promise<void>;
  /** Stichprobenabgleich gegen /generation nach dem Lauf; Standard an (SPEC 10). */
  generationCheck?: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString();

export async function runScreen(opts: ScreenOptions): Promise<ScreenResult> {
  const now = opts.now ?? Date.now;
  const { profile } = opts.profile;
  const startMs = now();
  const stamp = iso(startMs).replace(/[:.]/g, "-");
  const experimentId = opts.experimentId ?? `exp-${profile.profile_id}-${stamp}`;
  const runId = `screen-${stamp}`;
  const outDir = join(opts.outRoot, runId);
  await mkdir(outDir, { recursive: true });

  const allTasks = opts.suite.manifest.tasks;
  const unknown = (opts.taskIds ?? []).filter((id) => !allTasks.some((t) => t.task_id === id));
  const tasks = opts.taskIds ? allTasks.filter((t) => opts.taskIds!.includes(t.task_id)) : allTasks;
  const plan = planScreen(tasks, opts.price, opts.fx, profile.budget, opts.planned);

  // Gründe, vor jedem Kandidatenrequest nicht zu starten (Konzept 7.4, 9, 12.3)
  const blockers = [...plan.reasons];
  if (profile.experiment.preset !== "screen") blockers.push(`Preset ${profile.experiment.preset} wird noch nicht unterstützt (Verify folgt in Etappe D)`);
  if (unknown.length) blockers.push(`unbekannte Aufgaben: ${unknown.join(", ")}`);
  if (tasks.length === 0) blockers.push("keine Aufgabe ausgewählt");
  for (const t of tasks) if (!opts.adapters[t.runtime]) blockers.push(`${t.task_id}: kein Adapter für Ausführungsweg ${t.runtime}`);

  const records: TrialRecord[] = tasks.map((t) => ({
    task_id: t.task_id, trial_id: null, status: "not_run", reason: null, started_at: null, finished_at: null, elapsed_ms: null, grade: null,
  }));

  const ledger = new Ledger(join(outDir, "ledger.sqlite"));
  let stopReason: string | null = null;
  let globalDeadline = Number.POSITIVE_INFINITY;
  let generationCheck: ScreenResult["generation_check"] = null;
  try {
    if (blockers.length) {
      stopReason = `nicht gestartet: ${blockers.join("; ")}`;
      for (const r of records) r.reason = stopReason;
      return await finish();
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
      thinking,
      now,
    });
    const proxyUrl = await proxy.listen();
    const experimentDeadline = startMs + profile.experiment.active_deadline_screen_minutes * 60_000;
    globalDeadline = startMs + profile.experiment.active_deadline_total_minutes * 60_000;

    try {
      // Seriell: Teil der Kostenkontrolle (concurrency 1)
      for (const [i, task] of tasks.entries()) {
        const rec = records[i]!;
        const halted = ledger.getExperiment(experimentId)!.halted_reason;
        if (halted) {
          stopReason ??= `Experiment gestoppt: ${halted}`;
          rec.reason = stopReason;
          continue;
        }
        const t0 = now();
        if (t0 >= experimentDeadline) {
          stopReason ??= "aktive Screen-Deadline erreicht";
          rec.reason = stopReason;
          continue;
        }
        await runTrial(task, rec, proxy, proxyUrl, Math.min(t0 + task.limits.max_minutes * 60_000, experimentDeadline), thinking);
      }
    } finally {
      await proxy.close();
    }

    // Offene Requests begrenzt nachführen; erzeugt keine neue Modellantwort
    await reconcileWithBackoff(ledger, experimentId, { baseUrl: opts.upstreamBaseUrl, apiKey: opts.apiKey, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) }, opts.price!, {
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

  async function runTrial(task: TaskEntry, rec: TrialRecord, proxy: ModelProxy, proxyUrl: string, deadlineMs: number, thinking: TrialContext["thinking"]): Promise<void> {
    const trialId = `${runId}-${task.task_id}`;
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
    const token = proxy.issueCredential(trialId, { reasoningShare: task.limits.max_reasoning_share ?? DEFAULT_REASONING_SHARE });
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
    const halted = ledger.getExperiment(experimentId)!.halted_reason;
    if (halted && outcome.kind === "completed") outcome = { kind: "limit_stopped", reason: `Experiment gestoppt: ${halted}` };

    if (outcome.kind !== "completed") {
      rec.status = outcome.kind;
      rec.reason = outcome.reason;
      return;
    }
    // Ein erfolgreicher Prozess-Exit ist noch kein Bestehen (Konzept 2.1): Bewertung am Endzustand
    const grader = opts.graders?.[task.task_id];
    if (!grader) {
      rec.status = "pending_review";
      rec.reason = "kein Grader für diese Aufgabe";
      return;
    }
    try {
      rec.grade = await grader.grade({ task, suiteDir: opts.suiteDir, workDir, deadlineMs: globalDeadline });
      rec.status = rec.grade.pass === null ? "pending_review" : rec.grade.pass ? "passed" : "failed";
      rec.reason = rec.grade.detail ?? null;
    } catch (e) {
      // Fehler im Grader ist kein Modellversagen: technische Ergebnisse liegen vor, Urteil offen
      rec.status = "pending_review";
      rec.reason = `Grader-Fehler: ${(e as Error).message}`;
    }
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
        completed: records.filter((r) => ["passed", "failed", "pending_review"].includes(r.status)).length,
        passed: records.filter((r) => r.status === "passed").length,
      },
      generation_check: generationCheck,
      trials: records,
    };
    await writeFile(join(outDir, "results.json"), `${JSON.stringify(result, null, 2)}\n`);
    if (result.started) {
      const manifest: RunManifest = {
        runner_version: opts.runner.version,
        runner_commit: opts.runner.commit,
        suite: {
          suite_id: opts.suite.manifest.suite_id,
          suite_version: opts.suite.manifest.suite_version,
          package_sha256: opts.suite.packageSha256,
          provenance: opts.suite.provenance,
        },
        profile_id: profile.profile_id,
        model: profile.model.id,
        price: opts.price!,
        fx: opts.fx!,
        generated_at: iso(now()),
      };
      const statuses = Object.fromEntries(records.filter((r) => r.trial_id).map((r) => [r.trial_id!, r.status]));
      await writeReport(outDir, buildReport(ledger, experimentId, manifest, statuses));
    }
    return result;
  }
}
