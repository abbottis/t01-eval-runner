import type { JudgeConfig, RoutePrice } from "../../contracts/index.ts";
import type { Ledger } from "../accounting/ledger.ts";
import { type JudgeCallOutcome, type JudgePanel, type JudgeRequestBody, type JudgeSession, MAX_JUDGE_ATTEMPTS } from "../grading/judge.ts";
import { DEFAULT_REASONING_SHARE } from "../proxy/params.ts";
import type { ModelProxy } from "../proxy/server.ts";

/**
 * Judges über denselben Proxy und dasselbe Kostenbuch wie die Kandidaten (Konzept 6.1, Abnahmetest 4):
 * je Kandidatentrial und Judge ein eigener Eintrag mit Rolle `judge`, eigenem Tarif, eigener Route und
 * eigener Thinking-Vorgabe. Kosten einschließlich Fehlversuchen zählen zum Judgebudget.
 */
export interface ProxyJudgePanelOptions {
  ledger: Ledger;
  proxy: ModelProxy;
  proxyUrl: string;
  experimentId: string;
  runId: string;
  prices: Record<string, RoutePrice>;
  deadlineMs: number;
  /** Tokenizer-Faktor je Judge-Modell; ohne Angabe gilt der Faktor des Proxys. */
  tokenizerFactor?: (model: string) => number;
  fetchImpl?: typeof fetch;
}

export function judgeTrialId(candidateTrialId: string, judgeId: string): string {
  return `${candidateTrialId}-judge-${judgeId}`;
}

export class ProxyJudgePanel implements JudgePanel {
  constructor(private readonly o: ProxyJudgePanelOptions) {}

  open(judge: JudgeConfig, ctx: { candidateTrialId: string; taskId: string }): JudgeSession {
    const price = this.o.prices[judge.judge_id];
    if (!price) throw new Error(`kein Tarif für Judge ${judge.judge_id}`);
    const trialId = judgeTrialId(ctx.candidateTrialId, judge.judge_id);
    this.o.ledger.registerTrial({
      trial_id: trialId,
      experiment_id: this.o.experimentId,
      run_id: this.o.runId,
      task_id: ctx.taskId,
      role: "judge",
      model: judge.model,
      max_requests: MAX_JUDGE_ATTEMPTS,
      max_input_tokens: MAX_JUDGE_ATTEMPTS * judge.limits.max_input_tokens,
      max_output_tokens: MAX_JUDGE_ATTEMPTS * judge.limits.max_output_tokens,
      deadline_ms: this.o.deadlineMs,
    });
    const token = this.o.proxy.issueCredential(trialId, {
      price,
      thinking: { mode: judge.thinking, ...(judge.thinking_effort ? { effort: judge.thinking_effort } : {}) },
      reasoningShare: judge.limits.max_reasoning_share ?? DEFAULT_REASONING_SHARE,
      ...(judge.provider_order ? { providerOrder: judge.provider_order } : {}),
      ...(this.o.tokenizerFactor ? { tokenizerFactor: this.o.tokenizerFactor(judge.model) } : {}),
    });
    const fetchImpl = this.o.fetchImpl ?? fetch;
    const url = `${this.o.proxyUrl}/chat/completions`;
    return {
      async ask(body: JudgeRequestBody): Promise<JudgeCallOutcome> {
        let res: Response;
        try {
          res = await fetchImpl(url, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          });
        } catch (e) {
          return { kind: "error", message: `Transportfehler: ${(e as Error).message}` };
        }
        const text = await res.text();
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* kein JSON */
        }
        if (res.status === 402) return { kind: "budget", message: json?.error?.message ?? "Budget" };
        if (res.status === 403) return { kind: "stopped", code: json?.error?.code ?? "stop", message: json?.error?.message ?? "" };
        if (!res.ok) return { kind: "error", message: `HTTP ${res.status}` };
        const content = json?.choices?.[0]?.message?.content;
        return { kind: "ok", content: typeof content === "string" ? content : null };
      },
      close: () => this.o.proxy.revokeCredential(token),
    };
  }
}
