import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  createBashToolDefinition,
  createEditToolDefinition,
  createExtensionRuntime,
  createReadToolDefinition,
  createWriteToolDefinition,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { PiToolName } from "../../contracts/index.ts";
import type { WorkspaceExecutor } from "../sandbox/executor.ts";
import { installToolResultNotes, type ToolResultNote } from "./limit-notice.ts";

/**
 * Pi über das SDK (`@earendil-works/pi-coding-agent`, exakt gepinnt) im Prozess der Teststeuerung.
 * Kein eigener Agentenloop. Festlegungen (Plan A.3):
 * - Session, Einstellungen, Zugangsdaten und Modellkatalog nur im Speicher; `~/.pi` wird nicht gelesen.
 * - Eigener ResourceLoader: keine Extensions (damit auch kein MCP/Codemode), Skills, Prompt-Templates oder Kontextdateien.
 * - Explizite Tools: read, bash, edit, write oder die im Manifest freigegebene Teilmenge (`tools`, C.4/R1);
 *   alle laufen über den WorkspaceExecutor (Container), nie lokal.
 * - Einziger Modellzugang ist der lokale Proxy mit dem Trial-Token; das Modell bestimmt der Proxy, nicht Pi.
 * - Limithinweise (v0.4.0): Eine Zeile mit dem laufenden Stand an jedem Werkzeugergebnis (limit-notice.ts).
 * - Kompaktierung aus. HTTP-Retries in pi-ai aus; Session-Retries klein und sichtbar, damit jeder
 *   Wiederholungsversuch als eigener Request durch den Proxy läuft und im Kostenbuch steht (Abnahmetest 25).
 */

/** Provider-ID, unter der der Proxy in Pi registriert wird. */
export const PI_PROVIDER_ID = "t01-proxy";
/** Platzhalter-Modell-ID; der Proxy ersetzt das Modell durch das an den Trial gebundene. */
export const PI_MODEL_ID = "trial-model";
/** Die vier Tools, die Pi im Trial höchstens erhält. Grep/Find/Ls würden lokal laufen und sind deshalb nicht dabei. */
export const PI_TOOLS = ["read", "bash", "edit", "write"] as const satisfies readonly PiToolName[];

/** Freigegebene Werkzeuge in fester Reihenfolge; ohne Angabe alle vier. Doppelte oder leere Listen lehnt schon der Vertrag ab. */
export function resolvePiTools(tools?: readonly PiToolName[]): PiToolName[] {
  if (!tools) return [...PI_TOOLS];
  if (tools.length === 0) throw new Error("Pi: mindestens ein Werkzeug erforderlich");
  return PI_TOOLS.filter((t) => tools.includes(t));
}

/**
 * Standardanteil des Trial-Outputrahmens, den Pi je Request höchstens anfragt (SPEC, offener Punkt 6, Variante a).
 * Ein Request ohne Usage (z. B. 5xx) bleibt reserviert; der Rest muss für einen Retry reichen.
 */
export const PI_MAX_TOKENS_SHARE = 0.25;

/** Höchstwert für `max_tokens` je Pi-Request: explizit gesetzt oder Standardanteil, immer unter dem Trialrahmen. */
export function piMaxTokensPerRequest(trialMaxOutputTokens: number, requested?: number): number {
  const value = requested ?? Math.floor(trialMaxOutputTokens * PI_MAX_TOKENS_SHARE);
  if (!Number.isInteger(value) || value <= 0 || value >= trialMaxOutputTokens) {
    throw new Error(`Pi: max_tokens je Request (${value}) muss kleiner als der Outputrahmen des Trials (${trialMaxOutputTokens}) sein`);
  }
  return value;
}

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface PiTrialOptions {
  /** Basis-URL des lokalen Proxys, z. B. http://127.0.0.1:1234/v1. */
  proxyBaseUrl: string;
  /** Lokales Trial-Token aus ModelProxy.issueCredential. Kein Providerschlüssel. */
  token: string;
  executor: WorkspaceExecutor;
  systemPrompt: string;
  /** Outputrahmen des Trials (Kostenbuch `max_output_tokens`); Pi fragt je Request weniger an. */
  trialMaxOutputTokens: number;
  /**
   * Kennwerte des Modellprofils; steuern Pis Kontextberechnung, nicht die Abrechnung.
   * maxTokens: Höchstwert je Request, muss unter trialMaxOutputTokens liegen (Standard: PI_MAX_TOKENS_SHARE).
   */
  model?: { contextWindow?: number; maxTokens?: number; reasoning?: boolean };
  /** Thinking ist Standard (Konzept); Non-Thinking ist ein eigenes Profil mit "off". */
  thinkingLevel?: ThinkingLevel;
  /** Session-Retries von Pi bei 5xx/429/Transportfehlern. Jeder Versuch ist ein eigener Proxy-Request. */
  retry?: { maxRetries: number; baseDelayMs: number };
  /** Freigegebene Werkzeuge (Manifest `tools`); ohne Angabe alle vier. Nicht genannte Werkzeuge werden nicht registriert. */
  tools?: readonly PiToolName[];
  /** Zusätzliche Werkzeuge, die im Runner-Prozess laufen (A7: validate_workflow); nie lokale Datei- oder Shellzugriffe. */
  extraTools?: ToolDefinition[];
  /**
   * Zeile, die an jedes Werkzeugergebnis angehängt wird (v0.4.0: laufender Stand der Limits, Konzept 7.2).
   * Wird je Werkzeugaufruf einmal abgefragt; null hängt nichts an.
   */
  toolResultNote?: () => string | null;
}

export interface PiTrialSession {
  session: AgentSession;
  /** Angehängte Zeilen je Werkzeugaufruf in Sendereihenfolge; leer ohne `toolResultNote` */
  toolResultNotes: ToolResultNote[];
  dispose(): Promise<void>;
}

export async function createPiTrialSession(opts: PiTrialOptions): Promise<PiTrialSession> {
  // Vor allem anderen prüfen: ein zu großer Wert soll stoppen, bevor ein Request entsteht
  const maxTokens = piMaxTokensPerRequest(opts.trialMaxOutputTokens, opts.model?.maxTokens);
  const tools = resolvePiTools(opts.tools);
  // Leeres, privates agentDir: Pi legt hier ggf. Laufzeitdateien ab; Nutzerkonfiguration bleibt unberührt
  const agentDir = await mkdtemp(join(tmpdir(), "t01-pi-"));
  try {
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(), // keine auth.json
      modelsPath: null, // keine models.json
      allowModelNetwork: false, // kein Katalogabruf aus dem Netz
      refreshOnCreate: false,
    });
    modelRuntime.registerProvider(PI_PROVIDER_ID, {
      name: "T01 lokaler Proxy",
      baseUrl: opts.proxyBaseUrl,
      apiKey: opts.token,
      api: "openai-completions",
      models: [
        {
          id: PI_MODEL_ID,
          name: "Trial-Modell (über Proxy)",
          reasoning: opts.model?.reasoning ?? true,
          input: ["text"],
          // Kosten bucht ausschließlich der Proxy; Pi rechnet nicht mit
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: opts.model?.contextWindow ?? 128_000,
          maxTokens,
        },
      ],
    });
    const model = modelRuntime.getModel(PI_PROVIDER_ID, PI_MODEL_ID);
    if (!model) throw new Error("Pi: Proxy-Modell wurde nicht registriert");

    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: {
        enabled: (opts.retry?.maxRetries ?? 1) > 0,
        maxRetries: opts.retry?.maxRetries ?? 1,
        baseDelayMs: opts.retry?.baseDelayMs ?? 2000,
        provider: { maxRetries: 0 }, // keine unsichtbaren HTTP-Wiederholungen in pi-ai
      },
      enableInstallTelemetry: false, // keine Attributions-Header, keine Installationsmeldung
    });

    const resourceLoader: ResourceLoader = {
      getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => opts.systemPrompt,
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources: () => {},
      reload: async () => {},
    };

    const { session } = await createAgentSession({
      cwd: opts.executor.workDir,
      agentDir,
      model,
      thinkingLevel: opts.thinkingLevel ?? "medium",
      modelRuntime,
      resourceLoader,
      sessionManager: SessionManager.inMemory(opts.executor.workDir),
      settingsManager,
      tools: [...tools, ...(opts.extraTools ?? []).map((t) => t.name)],
      customTools: [...createWorkspaceTools(opts.executor, tools), ...(opts.extraTools ?? [])],
    });

    const toolResultNotes = opts.toolResultNote ? installToolResultNotes(session, opts.toolResultNote).notes : [];

    return {
      session,
      toolResultNotes,
      async dispose() {
        session.dispose();
        await rm(agentDir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    await rm(agentDir, { recursive: true, force: true });
    throw e;
  }
}

/** Pi-Tools mit eigenen Operations: Ausführung im Arbeitsbereich statt auf dem Host. Nur die freigegebenen werden erzeugt. */
export function createWorkspaceTools(ex: WorkspaceExecutor, tools: readonly PiToolName[] = PI_TOOLS): ToolDefinition[] {
  const cwd = ex.workDir;
  const all: Record<PiToolName, unknown> = {
    read: createReadToolDefinition(cwd, {
      operations: {
        readFile: (p) => ex.readFile(p),
        access: (p) => ex.access(p, "read"),
      },
    }),
    write: createWriteToolDefinition(cwd, {
      operations: {
        writeFile: (p, c) => ex.writeFile(p, c),
        mkdir: (d) => ex.mkdir(d),
      },
    }),
    edit: createEditToolDefinition(cwd, {
      operations: {
        readFile: (p) => ex.readFile(p),
        writeFile: (p, c) => ex.writeFile(p, c),
        access: (p) => ex.access(p, "write"),
      },
    }),
    bash: createBashToolDefinition(cwd, {
      operations: {
        // Die von Pi übergebene Host-Umgebung (env) wird bewusst nicht weitergereicht
        exec: (command, dir, { onData, signal, timeout }) =>
          ex.exec(command, { cwd: dir, onData, ...(signal ? { signal } : {}), ...(timeout !== undefined ? { timeoutSec: timeout } : {}) }),
      },
    }),
  };
  // Die Fabriken liefern spezifisch typisierte Definitionen; customTools erwartet die allgemeine Form
  return resolvePiTools(tools).map((t) => all[t]) as unknown as ToolDefinition[];
}
