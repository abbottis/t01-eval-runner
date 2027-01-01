import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { RoutePrice } from "../../contracts/index.ts";
import {
  type ConversationState,
  conversationKey,
  type EstimateGate,
  fieldsHash,
  incrementalEstimate,
  marginFor,
  messageHashes,
  planIncremental,
} from "../accounting/incremental-estimate.ts";
import { DuplicateGenerationError, type EstimateDetail, type Ledger, PROVIDER_ACCESS_STATUSES } from "../accounting/ledger.ts";
import { estimateFromReference, referenceInputTokens } from "../accounting/tokenizer.ts";
import { normalizeOpenRouterUsage, reservationNano, settledCost } from "../accounting/usage.ts";
import type { ReasoningRoute } from "../provider/openrouter-models.ts";
import { applyReasoningCap, applyThinking, filterChatBody, type ThinkingPolicy } from "./params.ts";

/**
 * Lokaler OpenAI-kompatibler Proxy (Konzept 2.1). Einziger Modellzugang für Pi, n8n und Judges.
 * Läuft im Prozess der Teststeuerung; nur er kennt den echten Providerschlüssel.
 */

export interface ProxyOptions {
  ledger: Ledger;
  upstream: {
    /** z. B. https://openrouter.ai/api/v1 */
    baseUrl: string;
    apiKey: string;
    /** Nur für Tests: eigene fetch-Implementierung. */
    fetchImpl?: typeof fetch;
  };
  price: RoutePrice;
  tokenizerFactor: number;
  /** Fester Aufschlag in Token je Request für Kandidatenrequests (Profil); Judges ohne Aufschlag. Standard 0. */
  tokenizerOffset?: number;
  /** Thinking-Vorgabe aus dem Profil; Standard: Thinking wie von der Route vorgesehen, ohne festen Effort. */
  thinking?: ThinkingPolicy;
  /**
   * Mindest-Output in Token, mit dem je Kandidatenrequest reserviert wird (Profil `model.output_reserve_tokens`, v0.1.4):
   * Reservierung = Input-Schätzung + max(max_tokens, Wert). Für Routen, die max_tokens nicht einhalten. Judges: 0.
   */
  outputReserveTokens?: number;
  host?: string;
  now?: () => number;
}

export interface CredentialOptions {
  reasoningShare?: number;
  /** Reasoning-Steuerung der Kandidatenroute; fehlt sie (Judges), bleibt es beim Budget-Deckel. */
  reasoningRoute?: ReasoningRoute;
  price?: RoutePrice;
  thinking?: ThinkingPolicy;
  providerOrder?: string[];
  /** Eigener Tokenizer-Faktor (Judge-Modell); sonst der des Proxys (Kandidatenprofil). */
  tokenizerFactor?: number;
}

interface Credential extends CredentialOptions {
  trialId: string;
}

/** Header, mit dem n8n die Stufe innerhalb eines Trials benennt (A1). Ändert weder Trial noch Budget. */
export const STAGE_HEADER = "x-t01-stage-id";

export class ModelProxy {
  private server: Server | null = null;
  private readonly credentials = new Map<string, Credential>();
  // Letzter kontrollierter Stopp (403) je Trial: Clients wie n8n reichen den Fehlerkörper nicht weiter
  private readonly lastStops = new Map<string, string>(); // trial_id → Code
  // Letzter gesendeter Request je Unterhaltung (Trial + Stufe): nur Hashes und Request-ID, keine Inhalte (v0.1.3)
  private readonly conversations = new Map<string, ConversationState>();
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: ProxyOptions) {
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.upstream.fetchImpl ?? fetch;
  }

  /**
   * Lokale Zugangsdaten für genau einen registrierten Trial (Konzept 2.1: Bindung an Trial und Rolle).
   * `reasoningShare`: Reasoning-Deckel der Aufgabe (SPEC, Punkt 12); ohne Angabe kein Deckel.
   * `price`, `thinking`: eigene Vorgaben eines Judges (Etappe C.1); sonst gelten die des Kandidaten.
   * `providerOrder`: feste Route ohne Fallback (Judge aus dem Manifest, Kandidat aus dem Profil).
   */
  issueCredential(trialId: string, opts: CredentialOptions = {}): string {
    if (!this.opts.ledger.getTrial(trialId)) throw new Error(`Trial ${trialId} ist nicht registriert`);
    const token = `t01-local-${randomBytes(24).toString("hex")}`;
    this.credentials.set(token, { trialId, ...opts });
    return token;
  }

  /** Code des letzten 403-Stopps für diesen Trial (z. B. request_limit), sonst null. */
  lastStop(trialId: string): string | null {
    return this.lastStops.get(trialId) ?? null;
  }

  revokeCredential(token: string): void {
    this.credentials.delete(token);
  }

  async listen(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        if (!res.headersSent) sendError(res, 500, "proxy_error", (e as Error).message);
        else res.end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(port, this.opts.host ?? "127.0.0.1", resolve));
    const { port: p } = this.server.address() as AddressInfo;
    return `http://${this.opts.host ?? "127.0.0.1"}:${p}/v1`;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      return sendError(res, 404, "not_found", "Nur POST …/chat/completions wird angeboten");
    }
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const cred = this.credentials.get(token);
    if (!cred) return sendError(res, 401, "invalid_credential", "Unbekannte lokale Zugangsdaten");
    const { trialId } = cred;
    const trial = this.opts.ledger.getTrial(trialId)!;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(await readBody(req));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("kein Objekt");
    } catch (e) {
      return sendError(res, 400, "invalid_json", (e as Error).message);
    }

    const { body, dropped, requestedMaxTokens } = filterChatBody(parsed);
    const thinking = cred.thinking ?? this.opts.thinking ?? { mode: "standard" as const };
    const price = cred.price ?? this.opts.price;
    applyThinking(body, parsed, thinking, dropped, cred.reasoningRoute);
    const stream = body.stream === true;

    // Judges tragen einen eigenen Faktor und keinen Aufschlag; Kandidaten nutzen Faktor und Aufschlag des Profils
    const tokenizerFactor = cred.tokenizerFactor ?? this.opts.tokenizerFactor;
    const tokenizerOffset = cred.tokenizerFactor !== undefined ? 0 : (this.opts.tokenizerOffset ?? 0);
    const refInput = referenceInputTokens(body);
    const stageHeader = req.headers[STAGE_HEADER];
    const stageId = typeof stageHeader === "string" ? stageHeader : null;
    // Volle Schätzung (Regel bis v0.1.2) und inkrementelle Schätzung (v0.1.3) nebeneinander; das Gate wählt die entscheidende
    const estFull = estimateFromReference(refInput, tokenizerFactor, tokenizerOffset);
    const convKey = conversationKey(trialId, stageId);
    const hashes = messageHashes(body);
    const fields = fieldsHash(body);
    const plan = planIncremental(this.conversations.get(convKey), body, hashes, fields, (id) => this.opts.ledger.getRequest(id));
    // Ab v0.2.0 entscheidet immer die inkrementelle Schätzung (Konzept 1.5, 7.4 Punkt 2); die volle bleibt zur Diagnose im Kostenbuch
    const gate: EstimateGate = "incremental";
    const estimate: EstimateDetail = {
      est_full: estFull,
      est_incremental: incrementalEstimate(plan, tokenizerFactor, estFull),
      margin_tokens: marginFor(plan),
      method: plan.reason === "continuation" ? "incremental" : "full",
      reason: plan.reason,
      base_request_id: plan.base_request_id,
      base_input_tokens: plan.base_input_tokens,
      base_output_tokens: plan.base_output_tokens,
      new_ref_tokens: plan.new_ref_tokens,
      gate,
    };
    const estInput = estimate.est_incremental;

    // max_tokens durchsetzen: höchstens der verbleibende Outputrahmen des Trials (Konzept 7.4 Punkt 3)
    const remainingOut = this.opts.ledger.remainingOutputTokens(trialId);
    const maxTokens = Math.min(requestedMaxTokens ?? remainingOut, remainingOut);
    if (maxTokens <= 0) {
      this.lastStops.set(trialId, "output_limit");
      const message = "Outputrahmen des Trials ist ausgeschöpft";
      this.opts.ledger.recordRejection({
        trial_id: trialId, stage_id: stageId, code: "output_limit", message, est_input_tokens: estInput,
        requested_output_tokens: maxTokens, reserved_nano: null, tokenizer_factor: tokenizerFactor, estimate, now_ms: this.now(),
      });
      return sendError(res, STOP_STATUS, "output_limit", message);
    }
    if (requestedMaxTokens !== null && requestedMaxTokens > remainingOut) dropped.push(`max_tokens>${remainingOut} (gekappt)`);
    applyReasoningCap(body, maxTokens, cred.reasoningShare, thinking, dropped, cred.reasoningRoute);

    // Kostenreservierung mit Mindest-Output für Routen, die max_tokens überschreiten (v0.1.4); Trialgrenzen weiter mit max_tokens
    const reservedOutput = Math.max(maxTokens, cred.tokenizerFactor !== undefined ? 0 : (this.opts.outputReserveTokens ?? 0));
    const reservation = this.opts.ledger.reserve({
      trial_id: trialId,
      stage_id: stageId,
      est_input_tokens: estInput,
      max_output_tokens: maxTokens,
      reserved_output_tokens: reservedOutput,
      reserved_nano: reservationNano(estInput, reservedOutput, price),
      now_ms: this.now(),
      dropped_params: dropped,
      ref_input_tokens: refInput,
      tokenizer_factor: tokenizerFactor,
      tokenizer_offset: tokenizerOffset,
      history: reasoningHistory(body),
      estimate,
    });
    if (!reservation.ok) {
      const status = reservation.code.startsWith("budget") ? 402 : STOP_STATUS;
      if (status === STOP_STATUS) this.lastStops.set(trialId, reservation.code);
      return sendError(res, status, reservation.code, reservation.message);
    }
    const requestId = reservation.request_id;
    // Nur gesendete Requests werden Basis einer Fortsetzung; abgelehnte ändern die Unterhaltung nicht
    this.conversations.set(convKey, { request_id: requestId, message_hashes: hashes, fields_hash: fields });

    const upstreamBody = {
      ...body,
      model: trial.model,
      max_tokens: maxTokens,
      // Feste Route ohne Fallback (Konzept 3.1, 6.1): Judges aus dem Manifest, Kandidaten aus dem Profil
      ...(cred.providerOrder ? { provider: { order: cred.providerOrder, allow_fallbacks: false } } : {}),
      ...(stream ? { stream_options: { ...(body.stream_options as object | undefined), include_usage: true } } : {}),
      usage: { include: true },
    };

    const controller = new AbortController();
    const deadlineTimer = setTimeout(() => controller.abort(new Error("Trial-Deadline erreicht")), Math.max(0, trial.deadline_ms - this.now()));
    res.on("close", () => {
      if (!res.writableEnded) controller.abort(new Error("Client hat die Verbindung getrennt"));
    });

    let upstream: Response;
    try {
      upstream = await this.fetchImpl(`${this.opts.upstream.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.upstream.apiKey}` },
        body: JSON.stringify(upstreamBody),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(deadlineTimer);
      // Ob der Provider bereits rechnet, ist unbekannt: Reservierung bleibt offen, nicht null
      this.opts.ledger.markPending(requestId, { generation_id: null, error: `Transportfehler: ${(e as Error).message}`, now_ms: this.now() });
      return sendError(res, 502, "upstream_unreachable", (e as Error).message);
    }

    try {
      if (stream && upstream.ok && upstream.body) await this.relayStream(requestId, upstream, res, price);
      else await this.relayJson(requestId, upstream, res, price);
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  private async relayJson(requestId: string, upstream: Response, res: ServerResponse, price: RoutePrice): Promise<void> {
    const text = await upstream.text();
    res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
    res.end(text);
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* Antwort ohne JSON: wie fehlende Usage behandeln */
    }
    const generationId = typeof json?.id === "string" ? json.id : null;
    if (upstream.ok && json) {
      const choice = json.choices?.[0];
      const details = choice?.message?.reasoning_details;
      // v0.4.0: Ende der Antwort und ob sie Inhalt trug (Konzept 7.2 „Höchstwert je Antwort“); der Inhalt selbst wird nicht gespeichert
      this.opts.ledger.noteResponse(requestId, {
        reasoning_details: Array.isArray(details) && details.length > 0,
        provider: typeof json.provider === "string" ? json.provider : null,
        finish_reason: typeof choice?.finish_reason === "string" ? choice.finish_reason : null,
        has_content: hasText(choice?.message?.content),
        has_tool_call: Array.isArray(choice?.message?.tool_calls) && choice.message.tool_calls.length > 0,
      });
    }
    const raw = json?.error?.message ?? json?.error ?? text;
    const message = upstream.ok ? "" : (typeof raw === "string" ? raw : JSON.stringify(raw)).split(this.opts.upstream.apiKey).join("[schlüssel]").slice(0, ERROR_TEXT_MAX);
    const routing = isRoutingRejection(upstream.status, message);
    if (PROVIDER_ACCESS_STATUSES.includes(upstream.status) || routing) {
      // Schlüssel abgelaufen, Guthaben leer, Zugang gesperrt oder kein Endpunkt auf der Route: kein Modellversagen, Lauf abbrechen
      this.opts.ledger.rejectByProvider(requestId, { status: upstream.status, message, generation_id: generationId, now_ms: this.now(), kind: routing ? "route" : "access" });
      return;
    }
    this.book(requestId, generationId, json?.usage, upstream.ok ? null : message ? `HTTP ${upstream.status}: ${message}` : `HTTP ${upstream.status}`, price);
  }

  /**
   * Leitet SSE unverändert weiter und liest dabei ID und Usage mit. Mehrfache Usage-Snapshots
   * werden nicht addiert; maßgeblich ist der letzte (Abnahmetest 7).
   */
  private async relayStream(requestId: string, upstream: Response, res: ServerResponse, price: RoutePrice): Promise<void> {
    res.writeHead(upstream.status, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const decoder = new TextDecoder();
    let buffer = "";
    let generationId: string | null = null;
    let lastUsage: unknown = null;
    let sawDone = false;
    let error: string | null = null;
    let sawDetails = false;
    let provider: string | null = null;
    let finishReason: string | null = null;
    let sawContent = false;
    let sawToolCall = false;

    const consumeLine = (line: string) => {
      if (!line.startsWith("data:")) return; // SSE-Kommentare wie ": OPENROUTER PROCESSING"
      const data = line.slice(5).trim();
      if (data === "[DONE]") {
        sawDone = true;
        return;
      }
      try {
        const chunk = JSON.parse(data);
        if (typeof chunk.id === "string") generationId ??= chunk.id;
        if (chunk.usage) lastUsage = chunk.usage;
        if (typeof chunk.provider === "string") provider ??= chunk.provider;
        const choice = chunk.choices?.[0];
        const details = choice?.delta?.reasoning_details;
        if (Array.isArray(details) && details.length > 0) sawDetails = true;
        if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
        if (hasText(choice?.delta?.content)) sawContent = true;
        if (Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length > 0) sawToolCall = true;
        if (chunk.error) error = `Streamfehler: ${JSON.stringify(chunk.error)}`;
      } catch {
        /* unvollständige oder fremde Zeile: weiterleiten, nicht auswerten */
      }
    };

    try {
      for await (const part of upstream.body as unknown as AsyncIterable<Uint8Array>) {
        res.write(part);
        buffer += decoder.decode(part, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          consumeLine(buffer.slice(0, nl).replace(/\r$/, ""));
          buffer = buffer.slice(nl + 1);
        }
      }
      if (buffer) consumeLine(buffer);
    } catch (e) {
      error = `Stream abgebrochen: ${(e as Error).message}`;
    }
    res.end();
    if (!sawDone && !error) error = "Stream ohne Abschluss beendet";
    if (upstream.ok) this.opts.ledger.noteResponse(requestId, { reasoning_details: sawDetails, provider, finish_reason: finishReason, has_content: sawContent, has_tool_call: sawToolCall });
    this.book(requestId, generationId, lastUsage, lastUsage ? null : error, price);
  }

  private book(requestId: string, generationId: string | null, rawUsage: unknown, error: string | null, price: RoutePrice): void {
    const usage = normalizeOpenRouterUsage(rawUsage);
    try {
      if (usage) {
        const cost = settledCost(usage, price);
        this.opts.ledger.settle(requestId, {
          usage,
          cost_nano: cost.nano,
          cost_source: cost.source as "measured" | "calculated",
          generation_id: generationId,
          raw_usage: rawUsage,
          now_ms: this.now(),
        });
      } else {
        this.opts.ledger.markPending(requestId, { generation_id: generationId, error: error ?? "Antwort ohne Usage", now_ms: this.now() });
      }
    } catch (e) {
      if (!(e instanceof DuplicateGenerationError)) throw e;
      // Dieselbe Generation ist schon gebucht: diesen Request offen lassen statt doppelt zu buchen
      this.opts.ledger.markPending(requestId, { generation_id: null, error: e.message, now_ms: this.now() });
    }
  }
}

/**
 * Abnahmetest 37: zählt im gesendeten Verlauf die Assistant-Nachrichten und davon jene mit nicht leerem
 * `reasoning_details` (ohne Inhalt zu speichern). Gibt es keine Assistant-Nachricht, bleibt es bei 0/0.
 */
export function reasoningHistory(body: Record<string, unknown>): { assistant: number; with_reasoning_details: number } {
  const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
  const assistant = messages.filter((m) => m && m.role === "assistant");
  return { assistant: assistant.length, with_reasoning_details: assistant.filter((m) => Array.isArray(m.reasoning_details) && m.reasoning_details.length > 0).length };
}

/**
 * Text außer Leerraum? `content` ist bei OpenAI-kompatiblen Antworten eine Zeichenkette oder eine Liste von Teilen
 * (`{type: "text", text}`); null, leer oder nur Leerraum gilt als kein Inhalt (v0.4.0).
 */
export function hasText(content: unknown): boolean {
  if (typeof content === "string") return content.trim().length > 0;
  if (Array.isArray(content)) return content.some((p) => p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" && (p as { text: string }).text.trim().length > 0);
  return false;
}

/** Höchstlänge des Fehlertexts im Kostenbuch (Schlüssel vorher geschwärzt). */
export const ERROR_TEXT_MAX = 200;

/**
 * OpenRouter findet auf der Route keinen Endpunkt (feste Route, Kontoeinstellungen wie Ausschluss von Anbietern mit
 * Training auf bezahlten Daten, Parameter): Konfigurationsfehler, kein Modellergebnis (Befund Pilot 1, 2026-12-01).
 */
export function isRoutingRejection(status: number, message: string): boolean {
  return status === 404 && /no endpoints found/i.test(message);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Kontrollierte Stopps (Trialgrenzen, Deadline, Experimentstopp) sind endgültig. 429 würde Pi und
 * andere Clients zu einem Retry verleiten (SPEC, Punkt 11); 403 gilt als nicht wiederholbar.
 * Budgetablehnungen bleiben 402.
 */
export const STOP_STATUS = 403;

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code, message, source: "t01-proxy" } }));
}
