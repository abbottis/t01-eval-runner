import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { performance } from "node:perf_hooks";
import { EMPTY_STAGE_REASON } from "../controller/limit-stop.ts";
import type { AdapterOutcome, TaskAdapter, TrialContext } from "../controller/screen.ts";
import { docker } from "../sandbox/docker.ts";
import { N8N_IMAGE } from "../sandbox/images.ts";
import { FORWARDER_PORT, PROXY_ALIAS, TrialSandbox } from "../sandbox/trial-sandbox.ts";

/**
 * Adapter für runtime `n8n` (A1, Konzept 2.1; A1-Vertrag mit der Suite, Etappe B.2).
 *
 * Je Trial ein frischer n8n-Container im internen Docker-Netz; erreichbar ist nur der Proxy über die
 * Weiterleitung. Kein Port auf dem Host. Ablauf:
 *   1. Suite-Workflow lesen, Platzhalter __T01_PROXY_BASE_URL__ durch die interne Proxy-Adresse ersetzen
 *      (Abbruch, wenn er fehlt oder danach noch vorkommt); Kopie nur im Trial-Ordner.
 *   2. Credential `t01-proxy` (httpHeaderAuth, Bearer <Trial-Token>) über stdin in den Container,
 *      `n8n import:credentials`, Datei sofort löschen. Das Token erscheint in keinem Log und keinem Artefakt.
 *   3. `n8n import:workflow`, `n8n publish:workflow`, dann `n8n start`.
 *   4. Webhook im Container per `node` aufrufen, Payload {run_id, trial_id, model, params}; Antwortmodus
 *      „when last node finishes“. Ende des Aufrufs = Ende des Arbeitsauftrags (monotone Uhr).
 * Quellen liegen schreibgeschützt unter /data/inputs, Ausgaben schreibt der Workflow nach /data/output (= ctx.workDir).
 */

export const PROXY_PLACEHOLDER = "__T01_PROXY_BASE_URL__";
export const CREDENTIAL_ID = "t01-proxy";
/** Feste Workflow-ID im frischen Container; n8n verlangt eine ID zum Veröffentlichen. */
export const WORKFLOW_ID = "t01WorkflowA0001";
const N8N_INPUTS = "/data/inputs";
const N8N_OUTPUT = "/data/output";
const N8N_PORT = 5678;
/** Höchstwartezeit, bis n8n nach `start` antwortet. */
const STARTUP_TIMEOUT_MS = 120_000;

/** Umgebung des n8n-Containers: alles abgeschaltet, was nach außen spricht oder Zugriff erweitert. */
export function n8nEnv(): Record<string, string> {
  return {
    N8N_ENCRYPTION_KEY: randomBytes(24).toString("hex"), // je Container neu; Datenverzeichnis ist ohnehin flüchtig
    N8N_LISTEN_ADDRESS: "127.0.0.1", // nur im Container erreichbar
    N8N_PORT: String(N8N_PORT),
    N8N_DIAGNOSTICS_ENABLED: "false",
    N8N_VERSION_NOTIFICATIONS_ENABLED: "false",
    N8N_TEMPLATES_ENABLED: "false",
    N8N_PERSONALIZATION_ENABLED: "false",
    N8N_COMMUNITY_PACKAGES_ENABLED: "false",
    N8N_HIRING_BANNER_ENABLED: "false",
    N8N_PUBLIC_API_DISABLED: "true",
    N8N_BLOCK_ENV_ACCESS_IN_NODE: "true", // kein $env in Workflows
    N8N_RESTRICT_FILE_ACCESS_TO: `${N8N_INPUTS};${N8N_OUTPUT}`,
    N8N_USER_FOLDER: "/home/node",
    DB_TYPE: "sqlite",
  };
}

export interface N8nAdapterOptions {
  /** Image, exakt gepinnt; Standard N8N_IMAGE. */
  image?: string;
}

export class N8nAdapter implements TaskAdapter {
  constructor(private readonly opts: N8nAdapterOptions = {}) {}

  async run(ctx: TrialContext): Promise<AdapterOutcome> {
    if (!ctx.task.workflow) return { kind: "infra_error", reason: "Aufgabe ohne workflow (Suite-Vertrag)" };
    const trialRoot = join(dirname(ctx.workDir), "n8n");
    const inputsDir = join(trialRoot, "inputs");
    await mkdir(inputsDir, { recursive: true });

    // 1. Workflow vorbereiten
    let prepared: { json: string; webhookPath: string };
    try {
      const raw = await readFile(join(ctx.suiteDir, ctx.task.workflow.path), "utf8");
      prepared = prepareWorkflow(raw, `http://${PROXY_ALIAS}:${FORWARDER_PORT}/v1`);
    } catch (e) {
      return { kind: "infra_error", reason: `Workflow: ${(e as Error).message}` };
    }
    await writeFile(join(trialRoot, "workflow.json"), prepared.json);
    for (const ref of ctx.task.inputs) {
      const to = join(inputsDir, normalize(ref.path));
      await mkdir(dirname(to), { recursive: true });
      await copyFile(join(ctx.suiteDir, ref.path), to);
    }

    const redact = (s: string) => s.split(ctx.token).join("[t01-token]");
    const log: Record<string, unknown> = { image: this.opts.image ?? N8N_IMAGE, webhook_path: prepared.webhookPath };
    let sandbox: TrialSandbox | undefined;
    const onAbort = () => void sandbox?.destroy();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    try {
      // 2./3. Container, Credential, Workflow, Start
      try {
        sandbox = await TrialSandbox.create({
          trialId: ctx.trialId,
          proxyPort: Number(new URL(ctx.proxyBaseUrl).port),
          image: this.opts.image ?? N8N_IMAGE,
          entrypoint: "sleep",
          command: ["2147483647"],
          mounts: [
            { src: inputsDir, dst: N8N_INPUTS, readonly: true },
            { src: ctx.workDir, dst: N8N_OUTPUT, readonly: false },
          ],
          tmpfs: { "/home/node/.n8n": "256m", "/home/node/.cache": "64m" },
          env: n8nEnv(),
          limits: { pids: 512, memory: "2g", cpus: "2", tmpSize: "128m" },
        });
        const credential = [{ id: CREDENTIAL_ID, name: CREDENTIAL_ID, type: "httpHeaderAuth", data: { name: "Authorization", value: `Bearer ${ctx.token}` } }];
        await this.exec(sandbox, ["sh", "-c", 'cat > /tmp/t01-cred.json && n8n import:credentials --input=/tmp/t01-cred.json; rc=$?; rm -f /tmp/t01-cred.json; exit $rc'], JSON.stringify(credential), redact, "import:credentials");
        await this.exec(sandbox, ["sh", "-c", 'cat > /tmp/t01-wf.json && n8n import:workflow --input=/tmp/t01-wf.json; rc=$?; rm -f /tmp/t01-wf.json; exit $rc'], prepared.json, redact, "import:workflow");
        await this.exec(sandbox, ["n8n", "publish:workflow", `--id=${WORKFLOW_ID}`], undefined, redact, "publish:workflow");
        // Log nur im Container (tmpfs); bei Fehlern gekürzt und ohne Token ins Laufprotokoll
        await docker(["exec", "-d", sandbox.workName, "sh", "-c", "n8n start > /tmp/n8n.log 2>&1"]);
        await waitForN8n(sandbox, prepared.webhookPath, ctx.signal);
      } catch (e) {
        if (ctx.signal.aborted) return { kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" };
        if (sandbox) log.n8n_log_tail = redact(await n8nLogTail(sandbox));
        return { kind: "infra_error", reason: redact((e as Error).message) };
      }

      // 4. Arbeitsauftrag über den Webhook
      const payload = {
        run_id: ctx.runId,
        trial_id: ctx.trialId,
        model: ctx.model,
        params: { max_output_tokens_per_request: ctx.maxOutputTokensPerRequest, thinking: ctx.thinking },
      };
      const t0 = performance.now();
      const res = await callWebhook(sandbox, prepared.webhookPath, payload, ctx.signal);
      log.elapsed_ms = Math.round(performance.now() - t0);
      log.webhook_status = res.status;
      log.webhook_body = res.body === null ? null : redact(res.body).slice(0, 2000);

      if (ctx.signal.aborted) return { kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" };
      if (res.status !== null && res.status >= 200 && res.status < 300) return { kind: "completed" };
      // n8n meldet Fehler im Workflow nur als 500 „Error in workflow“; den Proxy-Stopp kennt der Proxy selbst
      const stop = ctx.lastProxyStop();
      if (stop) return { kind: "limit_stopped", reason: stop };
      if (res.status === 500 && (res.body ?? "").includes("Error in workflow")) {
        // v0.4.0 (Konzept 4.1 A1 „Stufe ohne Inhalt“, Abnahmetest 51): Der Workflow der Suite bricht ab, wenn eine
        // Stufe am Höchstwert je Antwort endet oder leer bleibt. n8n nennt den Grund nicht; er steht im Kostenbuch
        // beim letzten Request des Trials (Stufe aus dem Header x-t01-stage-id, Antwortende, Inhalt).
        const stage = stageStop(ctx.lastResponse?.() ?? null);
        if (stage) {
          log.stage_stop = stage;
          ctx.reportDiagnostics?.({ stage_stop: { stage_id: stage.stage_id, cause: stage.cause } });
          // Ende am Höchstwert ist ein Aufgabenlimit: bewertet, bleibt „Limit erreicht“ (Konzept 6.3)
          if (stage.cause === "length") return { kind: "limit_stopped", reason: stage.text };
          // Leere Antwort ist kein Limit: reguläre Bewertung am Endzustand, der Grund steht davor
          return { kind: "completed", note: stage.text };
        }
        // Sonstiger Fehler im Workflow (z. B. unbrauchbare Modellantwort): Bewertung am Endzustand durch den Grader
        return { kind: "completed" };
      }
      // Alles andere liegt bei uns: Webhook nicht registriert (404), nicht erreichbar, unerwartete Antwort
      log.n8n_log_tail = redact(await n8nLogTail(sandbox));
      return { kind: "infra_error", reason: `Webhook-Antwort ${res.status ?? "keine"}: ${redact(res.body ?? "").slice(0, 300)}` };
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
      await sandbox?.destroy();
      await writeFile(join(trialRoot, "run.json"), `${JSON.stringify(log, null, 2)}\n`);
    }
  }

  private async exec(sb: TrialSandbox, cmd: string[], input: string | undefined, redact: (s: string) => string, label: string): Promise<void> {
    const r = await docker(["exec", ...(input !== undefined ? ["-i"] : []), sb.workName, ...cmd], input !== undefined ? { input } : {});
    if (r.code !== 0) throw new Error(`n8n ${label} fehlgeschlagen (${r.code}): ${redact(r.stderr.trim() || r.stdout.toString("utf8").trim()).slice(0, 500)}`);
  }
}

/**
 * Endete der Ablauf an einer Stufe ohne verwertbaren Inhalt? Maßgeblich ist die letzte Modellantwort des Trials:
 * `finish_reason` „length“ (am Höchstwert je Antwort, auch mit Teiltext) oder eine abgerechnete Antwort ohne Text und
 * ohne Werkzeugaufruf. Andere Workflowfehler ergeben null.
 */
export function stageStop(last: ReturnType<NonNullable<TrialContext["lastResponse"]>>): { stage_id: string | null; cause: "length" | "empty"; text: string } | null {
  if (!last) return null;
  const stage = last.stage_id ?? "unbekannt";
  if (last.finish_reason === "length") {
    return { stage_id: last.stage_id, cause: "length", text: `${EMPTY_STAGE_REASON}: Stufe ${stage} endete am Höchstwert je Antwort` };
  }
  if (last.settled && last.has_content === false && last.has_tool_call !== true) {
    return { stage_id: last.stage_id, cause: "empty", text: `${EMPTY_STAGE_REASON}: Stufe ${stage} lieferte eine leere Antwort` };
  }
  return null;
}

/**
 * Ersetzt den Proxy-Platzhalter textuell und prüft den Workflow: Platzhalter vorhanden und danach weg,
 * genau ein Webhook-Node. Setzt die feste Workflow-ID für den Import.
 */
export function prepareWorkflow(raw: string, proxyBaseUrl: string): { json: string; webhookPath: string } {
  if (!raw.includes(PROXY_PLACEHOLDER)) throw new Error(`Platzhalter ${PROXY_PLACEHOLDER} fehlt`);
  const replaced = raw.split(PROXY_PLACEHOLDER).join(proxyBaseUrl);
  if (replaced.includes(PROXY_PLACEHOLDER)) throw new Error(`Platzhalter ${PROXY_PLACEHOLDER} nach dem Ersetzen noch vorhanden`);
  const wf = JSON.parse(replaced) as { id?: string; nodes?: Array<{ type?: string; parameters?: Record<string, unknown> }> };
  const hooks = (wf.nodes ?? []).filter((n) => n.type === "n8n-nodes-base.webhook");
  if (hooks.length !== 1) throw new Error(`genau ein Webhook-Node erwartet, gefunden: ${hooks.length}`);
  const path = hooks[0]!.parameters?.path;
  if (typeof path !== "string" || !/^[A-Za-z0-9/_-]+$/.test(path)) throw new Error("Webhook-Pfad fehlt oder ist ungültig");
  if (hooks[0]!.parameters?.responseMode !== "lastNode") throw new Error('Webhook muss im Modus "lastNode" antworten');
  return { json: JSON.stringify({ ...wf, id: WORKFLOW_ID }), webhookPath: path };
}

async function n8nLogTail(sb: TrialSandbox): Promise<string> {
  const r = await docker(["exec", sb.workName, "sh", "-c", "tail -n 40 /tmp/n8n.log 2>/dev/null"]);
  return r.stdout.toString("utf8").slice(-4000);
}

/**
 * Wartet, bis n8n den Webhook registriert hat. Die Readiness allein reicht nicht: n8n meldet sich bereit,
 * bevor veröffentlichte Workflows aktiviert sind (gemessen: rund 1 s später). Geprüft wird per CORS-Preflight
 * (OPTIONS), das den Workflow nicht ausführt: registriert → 204 mit POST in Allow-Methods, sonst 500/404.
 */
async function waitForN8n(sb: TrialSandbox, webhookPath: string, signal: AbortSignal): Promise<void> {
  const deadline = performance.now() + STARTUP_TIMEOUT_MS;
  const probe = [
    `require('http').request({host:'127.0.0.1',port:${N8N_PORT},path:'/webhook/${webhookPath}',method:'OPTIONS',`,
    "headers:{origin:'http://t01','access-control-request-method':'POST'}},",
    "r=>process.exit(r.statusCode===204&&String(r.headers['access-control-allow-methods']||'').includes('POST')?0:1))",
    ".on('error',()=>process.exit(1)).end()",
  ].join("");
  while (performance.now() < deadline) {
    if (signal.aborted) throw new Error("abgebrochen");
    if ((await docker(["exec", sb.workName, "node", "-e", probe])).code === 0) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`n8n nicht bereit nach ${STARTUP_TIMEOUT_MS / 1000} s`);
}

/**
 * Ruft den Webhook im Container auf. http.request statt fetch: keine eingebauten Zeitlimits,
 * maßgeblich ist allein die Trial-Deadline (ctx.signal beendet den Container).
 */
async function callWebhook(sb: TrialSandbox, path: string, payload: unknown, signal: AbortSignal): Promise<{ status: number | null; body: string | null }> {
  const script = [
    "const http=require('http');let i='';process.stdin.on('data',c=>i+=c);process.stdin.on('end',()=>{",
    "const {path,body}=JSON.parse(i);",
    `const req=http.request({host:'127.0.0.1',port:${N8N_PORT},path:'/webhook/'+path,method:'POST',headers:{'content-type':'application/json'}},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>process.stdout.write(JSON.stringify({status:r.statusCode,body:b})))});`,
    "req.on('error',e=>process.stdout.write(JSON.stringify({status:null,body:String(e)})));req.end(JSON.stringify(body));});",
  ].join("");
  try {
    const r = await docker(["exec", "-i", sb.workName, "node", "-e", script], { input: JSON.stringify({ path, body: payload }), signal });
    try {
      return JSON.parse(r.stdout.toString("utf8"));
    } catch {
      return { status: null, body: r.stderr.slice(0, 500) };
    }
  } catch (e) {
    // Abbruch durch die Trial-Deadline beendet den docker-exec-Client; den Container baut run() ab
    return { status: null, body: signal.aborted ? "abgebrochen" : (e as Error).message };
  }
}
