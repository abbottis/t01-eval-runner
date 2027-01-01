import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Simulierter OpenRouter-Endpunkt für Softwaretests. Keine echten Modellaufrufe, keine Kosten.
 * Jede Anfrage an /chat/completions nimmt das nächste Szenario aus der Warteschlange.
 */

export type Usage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
};

export type Scenario =
  /**
   * provider: Anbieterfeld der Antwort; reasoningDetails: `reasoning_details` der Nachricht bzw. des ersten Deltas.
   * finishReason: Antwortende, Standard "stop" ("length" = am Höchstwert abgeschnitten); content "" = leere Antwort.
   */
  | { kind: "json"; id: string; usage: Usage | null; content?: string; provider?: string; reasoningDetails?: unknown[]; finishReason?: string }
  /**
   * usageSnapshots > 1 simuliert mehrfach gesendete Usage; der letzte Wert gilt.
   * toolCalls: Tool-Aufrufe im OpenAI-Streamformat (für Pi); dann finish_reason "tool_calls".
   */
  | { kind: "stream"; id: string; usage: Usage | null; usageSnapshots?: number; content?: string[]; toolCalls?: ToolCall[]; provider?: string; reasoningDetails?: unknown[]; finishReason?: string }
  /** Bricht die Verbindung nach dem ersten Chunk ab, ohne Usage. */
  | { kind: "stream_abort"; id: string }
  | { kind: "error"; status: number; body: unknown };

export interface ToolCall {
  id: string;
  name: string;
  /** JSON-kodierte Argumente, wie sie das Modell liefert. */
  arguments: string;
}

export interface RecordedRequest {
  path: string;
  headers: IncomingMessage["headers"];
  body: any;
}

export class FakeOpenRouter {
  readonly requests: RecordedRequest[] = [];
  readonly generationLookups: string[] = [];
  private readonly queue: Scenario[] = [];
  /** Antworten des Generation-Endpoints je ID. */
  readonly generations = new Map<string, unknown>();
  /** Einträge für GET /models (Modellkatalog); null = Endpoint nicht simuliert. */
  models: unknown[] | null = null;
  /** Antworten für /models/<id>/endpoints je Modell-ID. */
  readonly endpoints = new Map<string, unknown[]>();
  /** Antwort für GET /key (Schlüsselprüfung beim Start); Standard: gültiger Schlüssel ohne eigenes Limit. */
  key: { status: number; body: unknown } = { status: 200, body: { data: { label: "test", limit: null, limit_remaining: null } } };
  private server: Server | null = null;
  baseUrl = "";

  enqueue(...s: Scenario[]): this {
    this.queue.push(...s);
    return this;
  }

  /** Anzahl der Modellanfragen, die tatsächlich beim „Provider“ angekommen sind. */
  get completionCount(): number {
    return this.requests.filter((r) => r.path.endsWith("/chat/completions")).length;
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/v1`;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://x");
    this.requests.push({ path: url.pathname, headers: req.headers, body: raw ? JSON.parse(raw) : null });

    if (url.pathname.endsWith("/generation")) {
      const id = url.searchParams.get("id") ?? "";
      this.generationLookups.push(id);
      const data = this.generations.get(id);
      if (!data) return void res.writeHead(404).end(JSON.stringify({ error: { message: "not found" } }));
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
    }

    if (url.pathname.endsWith("/key") && req.method === "GET") {
      return void res.writeHead(this.key.status, { "content-type": "application/json" }).end(JSON.stringify(this.key.body));
    }

    const ep = /\/models\/(.+)\/endpoints$/.exec(url.pathname);
    if (ep && this.endpoints.has(ep[1]!)) {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { endpoints: this.endpoints.get(ep[1]!) } }));
    }
    if (url.pathname.endsWith("/models") && this.models) {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: this.models }));
    }

    const s = this.queue.shift();
    if (!s) return void res.writeHead(500).end(JSON.stringify({ error: { message: "kein Szenario" } }));

    switch (s.kind) {
      case "json":
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: s.id,
            ...(s.provider ? { provider: s.provider } : {}),
            choices: [{ index: 0, message: { role: "assistant", content: s.content ?? "ok", ...(s.reasoningDetails ? { reasoning_details: s.reasoningDetails } : {}) }, finish_reason: s.finishReason ?? "stop" }],
            ...(s.usage ? { usage: s.usage } : {}),
          }),
        );
        return;
      case "stream": {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": OPENROUTER PROCESSING\n\n");
        if (s.reasoningDetails) res.write(`data: ${JSON.stringify({ id: s.id, ...(s.provider ? { provider: s.provider } : {}), choices: [{ index: 0, delta: { reasoning_details: s.reasoningDetails } }] })}\n\n`);
        for (const part of s.content ?? (s.toolCalls ? [] : ["Hal", "lo"])) {
          res.write(`data: ${JSON.stringify({ id: s.id, ...(s.provider ? { provider: s.provider } : {}), choices: [{ index: 0, delta: { content: part } }] })}\n\n`);
        }
        (s.toolCalls ?? []).forEach((tc, index) => {
          const delta = { tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }] };
          res.write(`data: ${JSON.stringify({ id: s.id, choices: [{ index: 0, delta }] })}\n\n`);
        });
        const finish = s.finishReason ?? (s.toolCalls?.length ? "tool_calls" : "stop");
        res.write(`data: ${JSON.stringify({ id: s.id, choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`);
        const n = s.usage ? (s.usageSnapshots ?? 1) : 0;
        for (let i = 0; i < n; i++) {
          res.write(`data: ${JSON.stringify({ id: s.id, choices: [], usage: s.usage })}\n\n`);
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      case "stream_abort":
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ id: s.id, choices: [{ index: 0, delta: { content: "Hal" } }] })}\n\n`);
        setTimeout(() => res.destroy(), 10);
        return;
      case "error":
        res.writeHead(s.status, { "content-type": "application/json" });
        res.end(JSON.stringify(s.body));
        return;
    }
  }
}
