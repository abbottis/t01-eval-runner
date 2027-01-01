import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { N8nAllowlist, type N8nBuild } from "../../contracts/index.ts";
import { BUILD_TIME_REASON, isTaskLimit } from "../controller/limit-stop.ts";
import type { AdapterOutcome, TaskAdapter, TrialContext } from "../controller/screen.ts";
import { PiAdapter, type PiAdapterOptions } from "../pi/adapter.ts";
import { PI_NODE_IMAGE } from "../sandbox/images.ts";
import { DockerN8nImportBackend, loadN8nCatalog, N8N_VERSION, type N8nImportBackend, WorkflowValidator } from "./validator.ts";
import type { N8nNodeCatalog } from "./workflow-check.ts";

/**
 * Adapter für runtime `pi_n8n` (A7, C.4/R3; Konzept 4.1 A7, Runner-Vertrag C.4).
 *
 * Bauphase (höchstens `build_minutes`): Pi wie bei `pi_container` (Node-Arbeitsimage, nur Proxy erreichbar)
 * plus Werkzeug `validate_workflow`, das der Runner ausführt (validator.ts). Endet Pi von selbst, folgt die
 * Ausführungsphase (R3b, `N8nExecutionPhase`). Validatorzeit zählt zur Trialzeit, nicht als Request.
 *
 * Ab v0.4.0 (Konzept 4.1 A7 „Abgelaufene Bauzeit“, 6.3): Endet die Bauphase an der Bauzeit oder an einem
 * Aufgabenlimit des Proxys (Requests, Input, Output), wird die vorhandene Workflow-Datei trotzdem ausgeführt; das
 * Ergebnis bleibt `limit_stopped`, und der Controller bewertet den Arbeitsstand. Bis v0.3.5 endete der Trial dort
 * ohne Ausführung und ohne Bewertung (Entscheidung F2). Läuft die Frist des ganzen Versuchs ab, bleibt keine Zeit
 * für die Ausführung. Die Standzeile an den Werkzeugergebnissen zeigt die Bauzeit und die Zahl der Validierungen.
 */

/** Ausführungsphase in einer frischen Bewertungsinstanz (R3b). */
export interface N8nExecutionPhase {
  run(ctx: TrialContext, opts: { build: N8nBuild; deadlineMs: number }): Promise<AdapterOutcome>;
}

export interface PiN8nAdapterOptions {
  /** Arbeitsimage der Bauphase; Standard Node-22-Image wie A6 */
  image?: string;
  retry?: { maxRetries: number; baseDelayMs: number };
  /** Node-Katalog; Standard: einmal je Adapter aus dem gepinnten n8n-Image gelesen */
  catalog?: () => Promise<N8nNodeCatalog>;
  /** Validierungsinstanz; Standard: frischer n8n-Container je Aufruf */
  backend?: (build: N8nBuild) => N8nImportBackend;
  /** Ausführungsphase (R3b); fehlt sie, endet der Trial nach dem Bau mit infra_error */
  execution?: N8nExecutionPhase;
  /** Bauphase, austauschbar für Tests ohne Docker; Standard: PiAdapter */
  pi?: (opts: PiAdapterOptions) => TaskAdapter;
  now?: () => number;
}

export const VALIDATE_TOOL = "validate_workflow";

export class PiN8nAdapter implements TaskAdapter {
  private catalogPromise: Promise<N8nNodeCatalog> | undefined;
  constructor(private readonly opts: PiN8nAdapterOptions = {}) {}

  private catalog(): Promise<N8nNodeCatalog> {
    this.catalogPromise ??= (this.opts.catalog ?? (() => loadN8nCatalog()))();
    return this.catalogPromise;
  }

  async run(ctx: TrialContext): Promise<AdapterOutcome> {
    const build = ctx.task.n8n_build;
    if (!build) return { kind: "infra_error", reason: "Aufgabe ohne n8n_build (Suite-Vertrag)" };
    const now = this.opts.now ?? Date.now;
    let allowlist: N8nAllowlist;
    let catalog: N8nNodeCatalog;
    try {
      allowlist = N8nAllowlist.parse(JSON.parse(await readFile(join(ctx.suiteDir, build.allowlist.path), "utf8")));
      catalog = await this.catalog();
    } catch (e) {
      return { kind: "infra_error", reason: `Validator: ${(e as Error).message.slice(0, 300)}` };
    }

    let validator: WorkflowValidator | undefined;
    const backend = this.opts.backend?.(build) ?? new DockerN8nImportBackend({ credential: build.placeholders.credential });
    const logFile = join(dirname(ctx.workDir), "n8n", "validator.jsonl");
    const pi = (this.opts.pi ?? ((o: PiAdapterOptions) => new PiAdapter(o)))({
      image: this.opts.image ?? PI_NODE_IMAGE,
      ...(this.opts.retry ? { retry: this.opts.retry } : {}),
      extraTools: (_c, executor) => {
        validator = new WorkflowValidator({ build, catalog, allowlist: allowlist.nodes, executor, backend, logFile, now });
        return { tools: [validateTool(validator, build)], promptLines: [validatePromptLine(build)] };
      },
    });

    // Bauphase mit eigener Frist; die Trialfrist bricht sie ebenfalls ab
    const buildCtl = new AbortController();
    let buildTimedOut = false;
    const timer = setTimeout(() => {
      buildTimedOut = true;
      buildCtl.abort(new Error("Bauzeit abgelaufen"));
    }, build.build_minutes * 60_000);
    const onTrialAbort = () => buildCtl.abort(ctx.signal.reason);
    ctx.signal.addEventListener("abort", onTrialAbort, { once: true });
    if (ctx.signal.aborted) buildCtl.abort(ctx.signal.reason);
    let outcome: AdapterOutcome;
    const buildStart = now();
    // Für den Kandidaten zählt die Bauzeit, nicht die Frist des ganzen Versuchs (Konzept 7.2)
    const limitStatus: TrialContext["limitStatus"] = () => {
      const s = ctx.limitStatus?.();
      if (!s) return null;
      return {
        ...s,
        time: { elapsed_ms: now() - buildStart, total_ms: build.build_minutes * 60_000, label: "Bauzeit" },
        extra: [`Validierung ${Math.min(validator?.callCount ?? 0, build.validator_max_calls)} von ${build.validator_max_calls}`],
      };
    };
    try {
      outcome = await pi.run({ ...ctx, signal: buildCtl.signal, limitStatus });
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onTrialAbort);
      ctx.reportDiagnostics?.({ validator_calls: validator?.callCount ?? 0, validator_imports: validator?.importCount ?? 0 });
    }
    if (ctx.signal.aborted) return { kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" };
    // Bauphase am Limit: Der vorhandene Workflow wird trotzdem ausgeführt, das Ergebnis bleibt der Limitabbruch
    let limit: AdapterOutcome | null = null;
    if (buildTimedOut) limit = { kind: "limit_stopped", reason: `${BUILD_TIME_REASON} (build_minutes ${build.build_minutes})` };
    else if (outcome.kind === "limit_stopped" && isTaskLimit(outcome.reason)) limit = outcome;
    else if (outcome.kind !== "completed") return outcome;

    if (!this.opts.execution) return { kind: "infra_error", reason: "Ausführungsphase für pi_n8n nicht verfügbar" };
    const executed = await this.opts.execution.run(ctx, { build, deadlineMs: now() + build.run_minutes * 60_000 });
    if (!limit) return executed;
    // Scheitert die Ausführung an der Umgebung, zählt das; sonst bleibt der Grund aus der Bauphase
    return executed.kind === "infra_error" ? executed : limit;
  }
}

export function validatePromptLine(build: N8nBuild): string {
  return `Zusätzlich: ${VALIDATE_TOOL}({ path }) importiert eine Workflow-Datei aus dem Arbeitsverzeichnis testweise in n8n ${N8N_VERSION} und meldet Import- und Strukturfehler, eine Zeile je Befund. Es führt den Workflow nicht aus. Höchstens ${build.validator_max_calls} Aufrufe.`;
}

export function validateTool(validator: WorkflowValidator, build: N8nBuild): ToolDefinition {
  return {
    name: VALIDATE_TOOL,
    label: VALIDATE_TOOL,
    description: `Importiert eine n8n-Workflow-Datei aus dem Arbeitsverzeichnis testweise in eine frische n8n-Instanz (${N8N_VERSION}) und meldet Importfehler und Strukturbefunde, eine Zeile je Befund. Führt den Workflow nicht aus. Höchstens ${build.validator_max_calls} Aufrufe je Aufgabe.`,
    parameters: Type.Object({ path: Type.String({ description: `Pfad der Workflow-Datei relativ zum Arbeitsverzeichnis, z. B. ${build.artifact}` }) }),
    async execute(_id: string, params: { path: string }, signal: AbortSignal | undefined) {
      const r = await validator.validate(params.path, signal);
      return { content: [{ type: "text" as const, text: r.text }], details: { status: r.status } };
    },
  } as unknown as ToolDefinition;
}
