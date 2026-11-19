/**
 * Statische Prüfung eines vom Kandidaten erzeugten n8n-Workflows (A7, C.4/R3a; Konzept 4.1 A7, Runner-Vertrag C.4).
 * Rein und ohne Docker: Grundlage für das Validatorwerkzeug der Bauphase. Meldet Strukturbefunde, nie Prüffälle.
 * Regeln mit dem Suite-Thread abgestimmt (Vertrag, Ergänzungen R3 d und e). Der Suite-Grader prüft dieselben
 * Regeln unabhängig am abgegebenen workflow.json; dieser Befund entscheidet nichts.
 */

/** Node-Katalog der gepinnten n8n-Version: Typname → verfügbare typeVersions. */
export type N8nNodeCatalog = Record<string, number[]>;

export type WorkflowFindingCode =
  | "invalid_json"
  | "invalid_structure"
  | "duplicate_node_name"
  | "unknown_node_type"
  | "unavailable_type_version"
  | "node_not_allowed"
  | "dangling_connection"
  | "unconnected_node"
  | "webhook_count"
  | "webhook_method"
  | "webhook_response_mode"
  | "unexpected_credential"
  | "credential_missing"
  | "placeholder_missing"
  | "unknown_placeholder";

export interface WorkflowFinding {
  code: WorkflowFindingCode;
  node?: string;
  message: string;
}

export interface WorkflowCheckOptions {
  catalog: N8nNodeCatalog;
  allowlist: readonly string[];
  /** Platzhalter der Basis-URL, z. B. __T01_SERVICES_BASE_URL__ */
  baseUrlPlaceholder: string;
  /** Erlaubte Credential-ID bzw. -Name, z. B. t01-services */
  credential: string;
  /** Version für Meldungen, z. B. 2.44.5 */
  n8nVersion: string;
}

export const WEBHOOK_TYPE = "n8n-nodes-base.webhook";
export const STICKY_NOTE_TYPE = "n8n-nodes-base.stickyNote";

interface RawNode {
  name?: unknown;
  type?: unknown;
  typeVersion?: unknown;
  parameters?: Record<string, unknown>;
  credentials?: Record<string, { id?: unknown; name?: unknown } | undefined>;
}

/** Trigger brauchen keinen Eingang; Sticky Notes sind keine Ausführungsknoten. */
function isTrigger(type: string): boolean {
  return type === WEBHOOK_TYPE || /trigger$/i.test(type);
}

export function checkWorkflow(text: string, opts: WorkflowCheckOptions): WorkflowFinding[] {
  let wf: unknown;
  try {
    wf = JSON.parse(text);
  } catch (e) {
    return [{ code: "invalid_json", message: `Datei ist kein gültiges JSON: ${(e as Error).message.slice(0, 200)}` }];
  }
  if (!wf || typeof wf !== "object" || !Array.isArray((wf as { nodes?: unknown }).nodes)) {
    return [{ code: "invalid_structure", message: "Workflow braucht ein Objekt mit dem Feld nodes (Liste)" }];
  }
  const nodes = (wf as { nodes: RawNode[] }).nodes;
  const connections = (wf as { connections?: unknown }).connections ?? {};
  if (typeof connections !== "object" || connections === null || Array.isArray(connections)) {
    return [{ code: "invalid_structure", message: "Feld connections muss ein Objekt sein" }];
  }
  const findings: WorkflowFinding[] = [];
  const allowed = new Set(opts.allowlist);
  const names = new Map<string, RawNode>();

  for (const [i, n] of nodes.entries()) {
    if (!n || typeof n !== "object" || typeof n.name !== "string" || typeof n.type !== "string") {
      findings.push({ code: "invalid_structure", message: `Node an Position ${i + 1} ohne name oder type` });
      continue;
    }
    if (names.has(n.name)) findings.push({ code: "duplicate_node_name", node: n.name, message: `Node-Name „${n.name}“ kommt mehrfach vor` });
    names.set(n.name, n);
    const versions = opts.catalog[n.type];
    if (!versions) {
      findings.push({ code: "unknown_node_type", node: n.name, message: `Node-Typ ${n.type} ist in n8n ${opts.n8nVersion} nicht bekannt` });
    } else if (typeof n.typeVersion !== "number" || !versions.includes(n.typeVersion)) {
      findings.push({ code: "unavailable_type_version", node: n.name, message: `typeVersion ${String(n.typeVersion)} von ${n.type} ist in n8n ${opts.n8nVersion} nicht verfügbar (verfügbar: ${versions.join(", ")})` });
    }
    if (!allowed.has(n.type)) findings.push({ code: "node_not_allowed", node: n.name, message: `Node-Typ ${n.type} ist nicht freigegeben` });
    for (const [credType, ref] of Object.entries(n.credentials ?? {})) {
      if (!ref || (ref.id !== opts.credential && ref.name !== opts.credential)) {
        findings.push({ code: "unexpected_credential", node: n.name, message: `Credential ${credType} verweist nicht auf ${opts.credential}` });
      }
    }
  }

  // Verbindungen: Quelle und Ziel müssen existieren; jeder Nicht-Trigger-Node braucht einen Eingang
  const incoming = new Set<string>();
  for (const [source, outputs] of Object.entries(connections as Record<string, unknown>)) {
    if (!names.has(source)) findings.push({ code: "dangling_connection", node: source, message: `Verbindung von „${source}“: Node existiert nicht` });
    for (const branchList of Object.values((outputs ?? {}) as Record<string, unknown>)) {
      if (!Array.isArray(branchList)) continue;
      for (const branch of branchList) {
        if (!Array.isArray(branch)) continue;
        for (const target of branch as Array<{ node?: unknown }>) {
          const t = typeof target?.node === "string" ? target.node : null;
          if (t === null || !names.has(t)) findings.push({ code: "dangling_connection", node: source, message: `Verbindung von „${source}“ zu „${String(target?.node)}“: Ziel existiert nicht` });
          else incoming.add(t);
        }
      }
    }
  }
  for (const [name, n] of names) {
    const type = n.type as string;
    if (type === STICKY_NOTE_TYPE || isTrigger(type)) continue;
    if (!incoming.has(name)) findings.push({ code: "unconnected_node", node: name, message: `Node „${name}“ hat keinen Eingang` });
  }

  // Genau ein Webhook, POST, Antwort nach dem letzten Node
  const hooks = [...names.values()].filter((n) => n.type === WEBHOOK_TYPE);
  if (hooks.length !== 1) {
    findings.push({ code: "webhook_count", message: `genau ein Webhook-Node erwartet, gefunden: ${hooks.length}` });
  } else {
    const p = hooks[0]!.parameters ?? {};
    const name = hooks[0]!.name as string;
    if (p.httpMethod !== "POST") findings.push({ code: "webhook_method", node: name, message: `Webhook-Methode muss POST sein (gefunden: ${String(p.httpMethod ?? "Standard GET")})` });
    if (p.responseMode !== "lastNode") findings.push({ code: "webhook_response_mode", node: name, message: `Webhook muss mit responseMode "lastNode" antworten (gefunden: ${String(p.responseMode ?? "Standard onReceived")})` });
  }

  // Credential und Platzhalter
  const usesCredential = [...names.values()].some((n) => Object.values(n.credentials ?? {}).some((r) => r?.id === opts.credential || r?.name === opts.credential));
  if (!usesCredential) findings.push({ code: "credential_missing", message: `kein Node verweist auf das Credential ${opts.credential}` });
  if (!text.includes(opts.baseUrlPlaceholder)) findings.push({ code: "placeholder_missing", message: `Platzhalter ${opts.baseUrlPlaceholder} fehlt` });
  const others = new Set([...text.matchAll(/__T01_[A-Z0-9_]+__/g)].map((m) => m[0]).filter((p) => p !== opts.baseUrlPlaceholder));
  for (const p of others) findings.push({ code: "unknown_placeholder", message: `unbekannter Platzhalter ${p}` });

  return findings;
}

/** Eine Zeile je Befund, Klartext für das Modell (mit dem Suite-Thread abgestimmt). */
export function formatFindings(findings: WorkflowFinding[]): string[] {
  return findings.map((f) => `- ${f.code}${f.node ? ` (${f.node})` : ""}: ${f.message}`);
}
