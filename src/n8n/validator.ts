import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, posix } from "node:path";
import { performance } from "node:perf_hooks";
import type { N8nBuild } from "../../contracts/index.ts";
import { docker } from "../sandbox/docker.ts";
import type { WorkspaceExecutor } from "../sandbox/executor.ts";
import { N8N_IMAGE } from "../sandbox/images.ts";
import { SANDBOX_LABEL, WORK_DIR } from "../sandbox/trial-sandbox.ts";
import { n8nEnv, WORKFLOW_ID } from "./adapter.ts";
import { checkWorkflow, formatFindings, type N8nNodeCatalog, type WorkflowFinding } from "./workflow-check.ts";

/**
 * Validatorwerkzeug der A7-Bauphase (C.4/R3a; Konzept 4.1 A7, Abnahmetest 28).
 *
 * - Liest die Datei über den Arbeitscontainer (nicht über den Host-Pfad: ein Symlink im Arbeitsordner
 *   erreicht so nur das Container-Dateisystem).
 * - Statische Prüfung gegen Node-Katalog, Allowlist, Credential- und Platzhalterregeln (workflow-check.ts).
 * - Echter Import in eine frische Validierungsinstanz je Aufruf: eigener n8n-Container derselben gepinnten
 *   Version, `--network none`, ohne Proxy, Fixtureserver und Suite; `import:workflow` und `publish:workflow`
 *   per CLI, ohne `n8n start` (Entscheidung F1). Der Container wird danach entfernt.
 * - Führt keine Fixturefälle aus und nennt keine. Ab Aufruf max+1 nur Ablehnung, ohne Import.
 * - Jeder Aufruf steht in `validator.jsonl` (Startzeit, Dauer, Status, Antwortgröße, Datei-Hash).
 */

/** Gepinnte n8n-Version (Tag von N8N_IMAGE), für Meldungen und Protokoll. */
export const N8N_VERSION = /n8n:([^@]+)@/.exec(N8N_IMAGE)?.[1] ?? "unbekannt";
/** Interne Adresse des Fixtureservers in der Bewertungsinstanz; auch beim Validierungsimport eingesetzt. */
export const SERVICES_BASE_URL = "http://services:8080";
/** Höchstgröße der geprüften Datei. */
export const MAX_WORKFLOW_BYTES = 1_000_000;
/** Höchstgröße der Antwort an das Modell. */
export const MAX_RESULT_CHARS = 4_000;
/** Zeitlimit eines Validierungsimports. */
export const IMPORT_TIMEOUT_MS = 120_000;

export type ValidatorStatus = "ok" | "findings" | "import_error" | "rejected" | "error";

export interface ImportResult {
  /** ok: import und publish erfolgreich; import_error: Workflow lässt sich nicht importieren/veröffentlichen; error: Umgebung */
  status: "ok" | "import_error" | "error";
  /** Gekürzte, bereinigte Meldung von n8n */
  message: string;
}

/** Importiert einen vorbereiteten Workflow in eine frische Instanz. */
export interface N8nImportBackend {
  importAndPublish(workflowJson: string, signal?: AbortSignal): Promise<ImportResult>;
}

export interface ValidatorLogEntry {
  call: number;
  started_at: string;
  duration_ms: number;
  status: ValidatorStatus;
  path: string | null;
  file_sha256: string | null;
  finding_codes: string[];
  import_status: ImportResult["status"] | null;
  result_chars: number;
}

export interface WorkflowValidatorOptions {
  build: N8nBuild;
  catalog: N8nNodeCatalog;
  allowlist: readonly string[];
  executor: WorkspaceExecutor;
  backend: N8nImportBackend;
  /** Pfad von validator.jsonl auf dem Host */
  logFile: string;
  now?: () => number;
}

export class WorkflowValidator {
  private calls = 0;
  private imports = 0;
  /** Aufrufe laufen nacheinander, auch wenn das Modell mehrere in einer Antwort schickt (Pi führt sie parallel aus) */
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly opts: WorkflowValidatorOptions) {}

  get callCount(): number {
    return this.calls;
  }
  get importCount(): number {
    return this.imports;
  }

  /**
   * Ein Validatoraufruf. Mehrere gleichzeitige Aufrufe werden in Eingangsreihenfolge nacheinander ausgeführt:
   * höchstens eine Validierungsinstanz zur Zeit, Nummer und Protokollzeile in Aufrufreihenfolge (Abnahmetest 28).
   */
  validate(path: string, signal?: AbortSignal): Promise<{ text: string; status: ValidatorStatus }> {
    const p = this.queue.then(() => this.validateOne(path, signal));
    this.queue = p.catch(() => {});
    return p;
  }

  private async validateOne(path: string, signal?: AbortSignal): Promise<{ text: string; status: ValidatorStatus }> {
    const call = ++this.calls;
    const max = this.opts.build.validator_max_calls;
    const startedAt = new Date((this.opts.now ?? Date.now)()).toISOString();
    const t0 = performance.now();
    const entry: ValidatorLogEntry = { call, started_at: startedAt, duration_ms: 0, status: "error", path: null, file_sha256: null, finding_codes: [], import_status: null, result_chars: 0 };
    let text: string;
    try {
      if (call > max) {
        entry.status = "rejected";
        text = `Validierung abgelehnt: höchstens ${max} Aufrufe je Aufgabe, dies ist Aufruf ${call}. Es wurde nichts geprüft.`;
      } else {
        const r = await this.run(call, max, path, entry, signal);
        text = r;
      }
    } catch (e) {
      entry.status = "error";
      text = `Validierung ${call} von ${max}: technischer Fehler der Prüfumgebung (${(e as Error).message.slice(0, 200)}).`;
    }
    if (text.length > MAX_RESULT_CHARS) text = `${text.slice(0, MAX_RESULT_CHARS - 40)}\n… (gekürzt)`;
    entry.duration_ms = Math.round(performance.now() - t0);
    entry.result_chars = text.length;
    await mkdir(dirname(this.opts.logFile), { recursive: true });
    await appendFile(this.opts.logFile, `${JSON.stringify(entry)}\n`);
    return { text, status: entry.status };
  }

  private async run(call: number, max: number, path: string, entry: ValidatorLogEntry, signal?: AbortSignal): Promise<string> {
    const head = `Validierung ${call} von ${max}`;
    const abs = resolveWorkPath(path);
    if (!abs) {
      entry.status = "import_error";
      return `${head}: Pfad ${JSON.stringify(path)} liegt nicht im Arbeitsverzeichnis ${WORK_DIR}.`;
    }
    entry.path = posix.relative(WORK_DIR, abs);
    let buf: Buffer;
    try {
      buf = await this.opts.executor.readFile(abs);
    } catch {
      entry.status = "import_error";
      return `${head}: Datei ${entry.path} nicht lesbar.`;
    }
    entry.file_sha256 = createHash("sha256").update(buf).digest("hex");
    if (buf.length > MAX_WORKFLOW_BYTES) {
      entry.status = "import_error";
      return `${head}: Datei ${entry.path} ist größer als ${MAX_WORKFLOW_BYTES} Bytes.`;
    }
    const text = buf.toString("utf8");
    const b = this.opts.build;
    const findings: WorkflowFinding[] = checkWorkflow(text, { catalog: this.opts.catalog, allowlist: this.opts.allowlist, baseUrlPlaceholder: b.placeholders.base_url, credential: b.placeholders.credential, n8nVersion: N8N_VERSION });
    entry.finding_codes = findings.map((f) => f.code);
    const lines = formatFindings(findings);
    if (findings.some((f) => f.code === "invalid_json" || f.code === "invalid_structure")) {
      entry.status = "import_error";
      return [`${head}: nicht importierbar, Struktur ungültig.`, `Befunde (${findings.length}):`, ...lines].join("\n");
    }
    this.imports++;
    const imp = await this.opts.backend.importAndPublish(prepareForImport(text, b.placeholders.base_url), signal);
    entry.import_status = imp.status;
    if (imp.status === "error") throw new Error(imp.message);
    const importLine = imp.status === "ok" ? `Import und Veröffentlichung in n8n ${N8N_VERSION}: ok.` : `Import in n8n ${N8N_VERSION} fehlgeschlagen: ${imp.message}`;
    entry.status = imp.status === "import_error" ? "import_error" : findings.length ? "findings" : "ok";
    return [`${head}: ${importLine}`, findings.length ? `Befunde (${findings.length}):` : "Keine Strukturbefunde.", ...lines].join("\n");
  }
}

/** Pfad relativ zu /work oder absolut unter /work; sonst null. */
export function resolveWorkPath(p: string): string | null {
  if (typeof p !== "string" || p.length === 0 || p.includes("\0")) return null;
  const abs = posix.normalize(p.startsWith("/") ? p : posix.join(WORK_DIR, p));
  return abs.startsWith(`${WORK_DIR}/`) ? abs : null;
}

/** Umgebungsbindung wie in der Bewertungsinstanz: Platzhalter textuell ersetzen, feste Workflow-ID. Keine Inhaltsreparatur. */
export function prepareForImport(text: string, placeholder: string): string {
  const wf = JSON.parse(text.split(placeholder).join(SERVICES_BASE_URL)) as Record<string, unknown>;
  return JSON.stringify({ ...wf, id: WORKFLOW_ID });
}

/**
 * Validierungsinstanz im Container: je Aufruf frisch, ohne Netz, nicht-root, read-only rootfs.
 * Credential `t01-services` mit Dummywert (nur damit die Referenz wie in der Bewertung auflösbar ist).
 */
export class DockerN8nImportBackend implements N8nImportBackend {
  constructor(private readonly opts: { credential: string; image?: string; timeoutMs?: number; dockerFn?: typeof docker }) {}

  async importAndPublish(workflowJson: string, signal?: AbortSignal): Promise<ImportResult> {
    const run = this.opts.dockerFn ?? docker;
    const name = `t01-n8n-validate-${randomBytes(4).toString("hex")}`;
    const credential = [{ id: this.opts.credential, name: this.opts.credential, type: "httpHeaderAuth", data: { name: "Authorization", value: "Bearer t01-validierung" } }];
    const env = n8nEnv();
    const script = [
      `node -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync(0,'utf8'));fs.writeFileSync('/tmp/c.json',JSON.stringify(d.c));fs.writeFileSync('/tmp/w.json',JSON.stringify(d.w))" || { echo T01_STEP=input >&2; exit 90; }`,
      "n8n import:credentials --input=/tmp/c.json >/dev/null 2>/tmp/err || { echo T01_STEP=credentials >&2; cat /tmp/err >&2; exit 91; }",
      "n8n import:workflow --input=/tmp/w.json >/dev/null 2>/tmp/err || { echo T01_STEP=import >&2; cat /tmp/err >&2; exit 92; }",
      `n8n publish:workflow --id=${WORKFLOW_ID} >/dev/null 2>/tmp/err || { echo T01_STEP=publish >&2; cat /tmp/err >&2; exit 93; }`,
    ].join(" && ");
    const args = [
      "run", "--rm", "-i", "--name", name, "--label", `${SANDBOX_LABEL}=1`, "--label", "t01.role=n8n-validate",
      "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000",
      "--pids-limit", "512", "--memory", "1g", "--cpus", "1",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m", "--tmpfs", "/home/node/.n8n:rw,nosuid,nodev,size=256m,uid=1000,gid=1000", "--tmpfs", "/home/node/.cache:rw,nosuid,nodev,size=64m,uid=1000,gid=1000",
      ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
      "--entrypoint", "sh", this.opts.image ?? N8N_IMAGE, "-c", script,
    ];
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.opts.timeoutMs ?? IMPORT_TIMEOUT_MS);
    const onAbort = () => ctl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const r = await run(args, { input: JSON.stringify({ c: credential, w: JSON.parse(workflowJson) }), signal: ctl.signal }).catch((e) => ({ code: null, stdout: Buffer.from(""), stderr: String(e) }));
      if (ctl.signal.aborted) return { status: "error", message: "Zeitlimit oder Abbruch der Validierungsinstanz" };
      if (r.code === 0) return { status: "ok", message: "" };
      const step = /T01_STEP=(\w+)/.exec(r.stderr)?.[1];
      const msg = cleanN8nMessage(r.stderr);
      if (step === "import" || step === "publish") return { status: "import_error", message: `${step === "import" ? "import:workflow" : "publish:workflow"}: ${msg}` };
      return { status: "error", message: `Schritt ${step ?? "Container"} (${r.code ?? "kein Code"}): ${msg}` };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      await run(["rm", "-f", name]).catch(() => {});
    }
  }
}

/** Entfernt Marker und Leerzeilen, kürzt; n8n-Meldungen enthalten keine Prüffälle. */
export function cleanN8nMessage(stderr: string): string {
  return stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("T01_STEP="))
    .slice(-12)
    .join(" | ")
    .slice(0, 1500);
}

/**
 * Node-Katalog der gepinnten n8n-Version, ohne Netz aus dem Image gelesen: `dist/types/nodes.json` der
 * Node-Pakete (Annahme, auf dem Mac geprüft in tests/n8n-validator.mac.test.ts).
 */
export async function loadN8nCatalog(opts: { image?: string; dockerFn?: typeof docker } = {}): Promise<N8nNodeCatalog> {
  const run = opts.dockerFn ?? docker;
  const script = `
const fs=require('fs'),path=require('path');
let base='/usr/local/lib/node_modules/n8n';
try{base=path.resolve(path.dirname(fs.realpathSync('/usr/local/bin/n8n')),'..');}catch{}
const out={};
for(const pkg of ['n8n-nodes-base','@n8n/n8n-nodes-langchain']){
  let dir;try{dir=path.dirname(require.resolve(pkg+'/package.json',{paths:[base]}));}catch{continue;}
  const f=path.join(dir,'dist','types','nodes.json');if(!fs.existsSync(f))continue;
  for(const n of JSON.parse(fs.readFileSync(f,'utf8'))){
    const name=n.name.startsWith(pkg+'.')?n.name:pkg+'.'+n.name.replace(/^.*\\./,'');
    const vs=Array.isArray(n.version)?n.version:[n.version];
    (out[name]=out[name]||new Set());vs.forEach(v=>out[name].add(Number(v)));
  }
}
process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(out).map(([k,s])=>[k,[...s].sort((a,b)=>a-b)]))));`;
  const r = await run(["run", "--rm", "--network", "none", "--read-only", "--user", "1000:1000", "--entrypoint", "node", opts.image ?? N8N_IMAGE, "-e", script]);
  if (r.code !== 0) throw new Error(`Node-Katalog nicht lesbar (${r.code}): ${r.stderr.slice(-300)}`);
  const catalog = JSON.parse(r.stdout.toString("utf8")) as N8nNodeCatalog;
  if (!catalog["n8n-nodes-base.webhook"]?.length) throw new Error("Node-Katalog unvollständig: n8n-nodes-base.webhook fehlt");
  return catalog;
}
