import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskEntry } from "../../contracts/index.ts";
import type { TrialContext } from "../../src/controller/screen.ts";
import type { Harness } from "./harness.ts";

/** TrialContext wie vom Controller, für Adaptertests ohne runScreen. Prüfsummen prüft der Suite-Lader, nicht der Adapter. */
export async function trialContext(
  h: Harness,
  opts: { trialId: string; suiteDir: string; task: Partial<TaskEntry> & Pick<TaskEntry, "task_id" | "runtime" | "briefing" | "inputs">; maxRequests?: number; maxOutputPerRequest?: number },
): Promise<{ ctx: TrialContext; workDir: string; abort: AbortController }> {
  const token = h.addTrial({ trial_id: opts.trialId, task_id: opts.task.task_id, ...(opts.maxRequests ? { max_requests: opts.maxRequests } : {}) });
  const workDir = join(await mkdtemp(join(tmpdir(), "t01-trial-")), opts.trialId, "work");
  await mkdir(workDir, { recursive: true });
  const task: TaskEntry = {
    title: opts.task.task_id,
    area: "knowledge_work",
    rubric: opts.task.briefing,
    graders: [{ kind: "deterministic", entrypoint: "graders/x.ts" }],
    limits: { max_minutes: 5, max_requests: opts.maxRequests ?? 6, max_input_tokens: 40_000, max_output_tokens: 16_000 },
    ...opts.task,
  } as TaskEntry;
  const abort = new AbortController();
  const ctx: TrialContext = {
    task,
    suiteDir: opts.suiteDir,
    runId: "run-test",
    trialId: opts.trialId,
    model: "author/model-a",
    workDir,
    proxyBaseUrl: h.proxyUrl,
    token,
    maxOutputTokensPerRequest: opts.maxOutputPerRequest ?? 2000,
    thinking: { mode: "standard" },
    signal: abort.signal,
    lastProxyStop: () => h.proxy.lastStop(opts.trialId),
    // Wie im Controller (v0.4.0): Stand und letzte Antwort aus dem Kostenbuch
    limitStatus: () => {
      const s = h.ledger.trialLimitState(opts.trialId);
      const total = task.limits.max_minutes * 60_000;
      return s ? { requests: s.requests, input_tokens: s.input_tokens, output_tokens: s.output_tokens, time: { elapsed_ms: total - (s.deadline_ms - Date.now()), total_ms: total } } : null;
    },
    lastResponse: () => {
      const r = h.ledger.lastResponse(opts.trialId);
      const bit = (v: number | null) => (v === null ? null : v === 1);
      return r ? { stage_id: r.stage_id, finish_reason: r.finish_reason, has_content: bit(r.response_has_content), has_tool_call: bit(r.response_has_tool_call), settled: r.status === "settled" } : null;
    },
  };
  return { ctx, workDir, abort };
}

export const ZERO_SHA = "0".repeat(64);
