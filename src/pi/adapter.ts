import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { performance } from "node:perf_hooks";
import type { AdapterOutcome, TaskAdapter, TrialContext } from "../controller/screen.ts";
import { PI_CALC_IMAGE, PI_NODE_IMAGE } from "../sandbox/images.ts";
import { TrialSandbox, WORK_DIR } from "../sandbox/trial-sandbox.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PiToolName } from "../../contracts/index.ts";
import type { WorkspaceExecutor } from "../sandbox/executor.ts";
import { formatLimitStatus, limitPromptLines } from "./limit-notice.ts";
import { createPiTrialSession, type PiTrialSession, resolvePiTools, type ThinkingLevel } from "./trial-session.ts";

/**
 * Adapter für runtime `pi` (A2, Rechenwerkzeuge) und `pi_container` (A6, Node-Laufzeit), Etappe B.3.
 *
 * Je Trial ein frischer Arbeitscontainer im internen Netz (nur der Proxy über die Weiterleitung erreichbar);
 * `ctx.workDir` ist als /work gemountet und enthält Kopien der Inputs. Pi läuft im Prozess der Teststeuerung
 * und spricht nur mit dem lokalen Proxy; seine Tools führen per docker exec im Container aus.
 * Endzustand für den Grader ist der Inhalt von `ctx.workDir`.
 */

/** Beschreibung je Werkzeug im Rahmen-Systemprompt. */
const TOOL_LABELS: Record<PiToolName, string> = {
  read: "read",
  write: "write",
  edit: "edit",
  bash: "bash (Shell im Arbeitsverzeichnis)",
};

/**
 * Rahmen-Systemprompt des Runners: nur Arbeitsumgebung und Werkzeuge, keine Aufgabeninhalte (die kommen aus dem Briefing).
 * Nennt nur die freigegebenen Werkzeuge (Manifest `tools`, C.4/R1). Ab v0.4.0 stehen in `extraLines` auch die Limits
 * des Versuchs (limit-notice.ts, Konzept 7.2).
 */
export function piSystemPrompt(tools?: readonly PiToolName[], extraLines: readonly string[] = []): string {
  const allowed = resolvePiTools(tools);
  // Reihenfolge wie im Rahmenprompt bis C.4: read, write, edit, bash
  const names = (["read", "write", "edit", "bash"] as const).filter((t) => allowed.includes(t)).map((t) => TOOL_LABELS[t]);
  const list = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} und ${names.at(-1)!}`;
  return [
    `Du bearbeitest eine Arbeitsaufgabe. Dein Arbeitsverzeichnis ist ${WORK_DIR}; dort liegen die Eingaben, und dort gehören alle Ergebnisse hin.`,
    `Werkzeuge: ${list}. Es gibt keinen Internetzugang.`,
    ...extraLines,
  ].join("\n");
}

/** Rahmen-Systemprompt mit allen vier Werkzeugen (Aufgaben ohne `tools`). */
export const PI_SYSTEM_PROMPT = piSystemPrompt();

/** Image je Ausführungsweg; exakt gepinnt (src/sandbox/images.ts). */
export const PI_IMAGES = { pi: PI_CALC_IMAGE, pi_container: PI_NODE_IMAGE } as const;

/** Profil-Thinking auf Pis Stufen: `off` bleibt aus; `standard` nutzt den Profil-Effort, sofern Pi ihn kennt. */
export function piThinkingLevel(thinking: TrialContext["thinking"]): ThinkingLevel {
  if (thinking.mode === "off") return "off";
  const known: ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh"];
  return known.includes(thinking.effort as ThinkingLevel) ? (thinking.effort as ThinkingLevel) : "medium";
}

/** Erkennt eine Ablehnung des Proxys in Pis Fehlertext, z. B. `402: {"code":"budget_role",…,"source":"t01-proxy"}`. */
export function proxyRejectionCode(errorMessage: string | undefined): string | null {
  if (!errorMessage || !errorMessage.includes("t01-proxy")) return null;
  return /"code"\s*:\s*"([a-z_]+)"/.exec(errorMessage)?.[1] ?? null;
}

/** Zusätzliche Werkzeuge eines Ausführungswegs (A7: validate_workflow) und ihre Zeilen im Rahmen-Systemprompt. */
export interface PiExtraTools {
  tools: ToolDefinition[];
  promptLines: string[];
}

export interface PiAdapterOptions {
  /** Arbeitsimage, exakt gepinnt. */
  image: string;
  /** Erzeugt je Trial zusätzliche Werkzeuge, sobald der Arbeitscontainer steht. */
  extraTools?: (ctx: TrialContext, executor: WorkspaceExecutor) => PiExtraTools;
  /** Session-Retries von Pi (Standard 1; jeder Versuch ist ein eigener Proxy-Request). */
  retry?: { maxRetries: number; baseDelayMs: number };
}

export class PiAdapter implements TaskAdapter {
  constructor(private readonly opts: PiAdapterOptions) {}

  async run(ctx: TrialContext): Promise<AdapterOutcome> {
    const logDir = join(dirname(ctx.workDir), "pi");
    await mkdir(logDir, { recursive: true });
    const redact = (s: string) => s.split(ctx.token).join("[t01-token]");
    const log: Record<string, unknown> = { image: this.opts.image, runtime: ctx.task.runtime };
    const events = { tool_calls: [] as string[], retries: 0 };

    let sandbox: TrialSandbox | undefined;
    let pi: PiTrialSession | undefined;
    const onAbort = () => {
      void pi?.session.abort();
      void sandbox?.destroy();
    };
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    try {
      // Umgebung: Briefing lesen, Inputs in den Arbeitsordner, Container, Pi-Session
      let briefing: string;
      try {
        briefing = await readFile(join(ctx.suiteDir, ctx.task.briefing.path), "utf8");
        for (const ref of ctx.task.inputs) {
          const to = join(ctx.workDir, normalize(ref.path));
          if (!to.startsWith(ctx.workDir)) throw new Error(`Input außerhalb des Arbeitsordners: ${ref.path}`);
          await mkdir(dirname(to), { recursive: true });
          await copyFile(join(ctx.suiteDir, ref.path), to);
        }
        sandbox = await TrialSandbox.create({ trialId: ctx.trialId, trialDir: ctx.workDir, proxyPort: Number(new URL(ctx.proxyBaseUrl).port), image: this.opts.image });
        const extra = this.opts.extraTools?.(ctx, sandbox.executor);
        pi = await createPiTrialSession({
          proxyBaseUrl: ctx.proxyBaseUrl,
          token: ctx.token,
          trialMaxOutputTokens: ctx.task.limits.max_output_tokens,
          executor: sandbox.executor,
          // v0.4.0: Limits des Versuchs im Rahmenprompt, laufender Stand an jedem Werkzeugergebnis (Konzept 7.2)
          systemPrompt: piSystemPrompt(ctx.task.tools, [...(extra?.promptLines ?? []), ...limitPromptLines(ctx.task, ctx.maxOutputTokensPerRequest)]),
          toolResultNote: () => {
            const status = ctx.limitStatus?.();
            return status ? formatLimitStatus(status) : null;
          },
          ...(ctx.task.tools ? { tools: ctx.task.tools } : {}),
          ...(extra ? { extraTools: extra.tools } : {}),
          model: { maxTokens: ctx.maxOutputTokensPerRequest, reasoning: ctx.thinking.mode !== "off" },
          thinkingLevel: piThinkingLevel(ctx.thinking),
          retry: this.opts.retry ?? { maxRetries: 1, baseDelayMs: 2_000 },
        });
      } catch (e) {
        if (ctx.signal.aborted) return { kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" };
        return { kind: "infra_error", reason: `Umgebung: ${redact((e as Error).message)}` };
      }
      if (ctx.signal.aborted) return { kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" };
      // Tatsächlich registrierte Werkzeuge aus der Session, nicht aus dem Manifest abgeschrieben (C.4/R1)
      log.tools = pi.session.getActiveToolNames();
      ctx.reportDiagnostics?.({ tools: pi.session.getActiveToolNames() });

      pi.session.subscribe((e: any) => {
        if (e.type === "tool_execution_start") events.tool_calls.push(e.toolName ?? "?");
        if (e.type === "auto_retry_start") events.retries++;
      });
      // Arbeitsauftrag: Ende des Prompts = Ende des Agentenlaufs (inklusive Pi-Retries)
      const t0 = performance.now();
      try {
        await pi.session.prompt(briefing);
      } catch (e) {
        log.prompt_error = redact((e as Error).message);
      }
      log.elapsed_ms = Math.round(performance.now() - t0);
      const last = pi.session.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      log.stop_reason = last?.stopReason ?? null;
      log.error = last?.errorMessage ? redact(last.errorMessage).slice(0, 500) : null;

      if (ctx.signal.aborted) return { kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" };
      // Kontrollierter Proxy-Stopp (403) oder Budgetablehnung (402): Grenze erreicht, kein Modellversagen
      const stop = ctx.lastProxyStop() ?? (last?.stopReason === "error" ? proxyRejectionCode(last.errorMessage) : null);
      if (stop) return { kind: "limit_stopped", reason: stop };
      // Sonstiges Ende (auch Providerfehler nach Retries): Bewertung am Endzustand durch den Grader
      return { kind: "completed" };
    } catch (e) {
      return { kind: "infra_error", reason: redact((e as Error).message) };
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      await pi?.dispose().catch(() => {});
      await sandbox?.destroy();
      Object.assign(log, events);
      // Welche Standzeile an welchem Werkzeugergebnis stand (Abnahmetest 46); die Session selbst speichert sie nicht
      log.limit_notes = pi?.toolResultNotes ?? [];
      await writeFile(join(logDir, "run.json"), `${JSON.stringify(log, null, 2)}\n`);
    }
  }
}
