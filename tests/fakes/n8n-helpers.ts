import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TaskEntry } from "../../contracts/index.ts";
import type { TrialContext } from "../../src/controller/screen.ts";
import type { Harness } from "./harness.ts";

/** Hilfen für n8n-Tests: TrialContext wie vom Controller, Suite-Verzeichnis = tests/fixtures/n8n. */

export const N8N_FIXTURES = resolve(import.meta.dirname, "../fixtures/n8n");

export async function n8nContext(
  h: Harness,
  opts: { trialId: string; workflow: string; maxRequests?: number; deadlineMs?: number },
): Promise<{ ctx: TrialContext; workDir: string; abort: AbortController }> {
  const token = h.addTrial({ trial_id: opts.trialId, task_id: "A1", ...(opts.maxRequests ? { max_requests: opts.maxRequests } : {}) });
  const workDir = join(await mkdtemp(join(tmpdir(), "t01-n8n-")), "trial", "work");
  await mkdir(workDir, { recursive: true });
  const sha = "0".repeat(64); // Prüfsummen prüft der Suite-Lader, nicht der Adapter
  const task: TaskEntry = {
    task_id: "A1",
    title: "Durchstich",
    area: "knowledge_work",
    runtime: "n8n",
    briefing: { path: "quellen/q1.md", sha256: sha },
    inputs: [{ path: "quellen/q1.md", sha256: sha }],
    rubric: { path: "quellen/q1.md", sha256: sha },
    graders: [{ kind: "deterministic", entrypoint: "graders/a1.ts" }],
    limits: { max_minutes: 5, max_requests: opts.maxRequests ?? 6, max_input_tokens: 40_000, max_output_tokens: 16_000 },
    workflow: { path: opts.workflow, sha256: sha },
  };
  const abort = new AbortController();
  const ctx: TrialContext = {
    task,
    suiteDir: N8N_FIXTURES,
    runId: "run-test",
    trialId: opts.trialId,
    model: "author/model-a",
    workDir,
    proxyBaseUrl: h.proxyUrl,
    token,
    maxOutputTokensPerRequest: 2000,
    thinking: { mode: "standard" },
    signal: abort.signal,
    lastProxyStop: () => h.proxy.lastStop(opts.trialId),
  };
  return { ctx, workDir, abort };
}
