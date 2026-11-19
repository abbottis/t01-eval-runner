import { createHash, randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { type N8nBuild, type N8nCaseRecord, N8nCases, type N8nExecutionRun } from "../../contracts/index.ts";
import type { AdapterOutcome, TrialContext } from "../controller/screen.ts";
import { docker } from "../sandbox/docker.ts";
import { N8N_IMAGE, PI_NODE_IMAGE } from "../sandbox/images.ts";
import { SANDBOX_LABEL } from "../sandbox/trial-sandbox.ts";
import { n8nEnv, WORKFLOW_ID } from "./adapter.ts";
import type { N8nExecutionPhase } from "./pi-n8n-adapter.ts";
import { SERVICES_BASE_URL } from "./validator.ts";
import { WEBHOOK_TYPE } from "./workflow-check.ts";

/**
 * Ausführungsphase von A7 (C.4/R3b; Konzept 4.1 A7, Runner-Vertrag C.4 mit Ergänzungen R3).
 *
 *   n8n-Bewertungsinstanz ──(internes Netz, ohne Weiterleitung: kein Proxy, kein Internet)──> Fixtureserver „services“:8080
 *
 * Frische Bewertungsinstanz je Trial, getrennt von jeder Validierungsinstanz. Nur Umgebungsbindung: Platzhalter
 * der Basis-URL textuell ersetzen, Credential importieren, feste Workflow-ID; keine Änderung an Nodes, Expressions
 * oder Verbindungen. Je Fall: Reset über den Steuerport (nur 127.0.0.1 im Fixturecontainer, per docker exec),
 * dann POST an den einzigen Webhook. Ergebnis nach `<workDir>/_execution/` (für den Grader `/artifacts/_execution/`).
 * Import-, Publish- und Registrierungsfehler des Workflows sind Ergebnis für den Grader (`completed`);
 * `infra_error` nur bei Fehlern der Runner-Umgebung (Docker, Fixtureserver, Credential-Import, n8n startet nicht).
 */

export const EXECUTION_DIR = "_execution";
const N8N_PORT = 5678;
const SERVICES_PORT = 8080;
const CONTROL_PORT = 8081;
const READY_TIMEOUT_MS = 120_000;
const FIXTURE_READY_TIMEOUT_MS = 30_000;
const WEBHOOK_REGISTER_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_CHARS = 4_000;

export interface DockerN8nExecutionOptions {
  dockerFn?: typeof docker;
  n8nImage?: string;
  fixtureImage?: string;
  now?: () => number;
  /** Nur für Tests: läuft nach der Webhook-Registrierung und vor dem ersten Fall, mit den Containernamen. */
  probe?: (c: { n8n: string; services: string; network: string }) => Promise<void>;
}

export class DockerN8nExecution implements N8nExecutionPhase {
  constructor(private readonly opts: DockerN8nExecutionOptions = {}) {}

  async run(ctx: TrialContext, { build, deadlineMs }: { build: N8nBuild; deadlineMs: number }): Promise<AdapterOutcome> {
    const run = this.opts.dockerFn ?? docker;
    const now = this.opts.now ?? Date.now;
    const t0 = performance.now();
    const trialRoot = dirname(ctx.workDir);
    const execDir = join(ctx.workDir, EXECUTION_DIR);
    const outDir = join(trialRoot, "n8n", "exec-out");
    const token = randomBytes(24).toString("hex");
    const redact = (s: string) => s.split(token).join("[t01-services-token]");
    const slug = `${ctx.trialId.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 28)}-${randomBytes(3).toString("hex")}`;
    const net = `t01-${slug}-evalnet`;
    const fx = `t01-${slug}-services`;
    const n8n = `t01-${slug}-eval`;
    const labels = ["--label", `${SANDBOX_LABEL}=1`, "--label", `t01.trial=${ctx.trialId}`];
    const hardening = ["--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000"];

    // Laufzeitfrist der Ausführungsphase; die Trialfrist bricht ebenfalls ab
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.max(0, deadlineMs - now()));
    const onTrialAbort = () => ctl.abort();
    ctx.signal.addEventListener("abort", onTrialAbort, { once: true });
    const left = () => Math.max(0, deadlineMs - now());

    const rec: N8nExecutionRun = {
      run_version: 1,
      n8n_image: this.opts.n8nImage ?? N8N_IMAGE,
      preexisting_execution_removed: false,
      artifact: { path: build.artifact, present: false, sha256: null, problem: null },
      placeholder_present: false,
      import: { status: "skipped", message: null },
      publish: { status: "skipped", message: null },
      start: { status: "skipped", message: null },
      webhook: { path: null, registered: false, problem: null },
      cases: [],
      run_ms: 0,
      n8n_log_tail: null,
      infra_error: null,
    };
    const exec = async (container: string, cmd: string[], input?: string, signal: AbortSignal = ctl.signal) =>
      run(["exec", ...(input !== undefined ? ["-i"] : []), container, ...cmd], { ...(input !== undefined ? { input } : {}), signal }).catch((e) => ({ code: null, stdout: Buffer.from(""), stderr: String(e) }));
    let outcome: AdapterOutcome = { kind: "completed" };
    try {
      // 1. Schutz: ein vom Kandidaten angelegtes _execution/ entfernen
      if (await exists(execDir)) {
        await rm(execDir, { recursive: true, force: true });
        rec.preexisting_execution_removed = true;
      }
      // Fälle zuerst: run.json nennt jeden Fall, auch wenn danach etwas scheitert
      const cases = N8nCases.parse(JSON.parse(await readFile(join(ctx.suiteDir, build.fixture_server.cases.path), "utf8")));
      rec.cases = cases.cases.map((c): N8nCaseRecord => ({ case_id: c.case_id, status: "not_run", http_status: null, content_type: null, duration_ms: null, response: null }));

      // 2. Artefakt des Kandidaten lesen (nur reguläre Datei im Arbeitsordner, kein Symlink)
      const wfText = await readArtifact(ctx.workDir, build.artifact, rec);
      let prepared: { json: string; webhookPath: string | null } | null = null;
      if (wfText !== null) {
        rec.placeholder_present = wfText.includes(build.placeholders.base_url);
        prepared = prepareEvaluationWorkflow(wfText, build.placeholders.base_url, rec);
      }

      // 3. Netz und Fixtureserver
      await mkdir(join(outDir, "store"), { recursive: true });
      await okOrThrow(run(["network", "create", "--internal", ...labels, net]), "Netz");
      await okOrThrow(
        run([
          "run", "-d", "--name", fx, ...labels, "--label", "t01.role=n8n-services", ...hardening, "--network", net, "--network-alias", "services",
          "--pids-limit", "128", "--memory", "256m", "--cpus", "1", "--tmpfs", "/tmp:rw,nosuid,nodev,size=32m",
          "--mount", `type=bind,src=${ctx.suiteDir},dst=/suite,readonly`, "--mount", `type=bind,src=${outDir},dst=/out`,
          "--workdir", "/tmp", this.opts.fixtureImage ?? PI_NODE_IMAGE,
          "node", `/suite/${build.fixture_server.entrypoint}`, "--cases", `/suite/${build.fixture_server.cases.path}`,
          "--port", String(SERVICES_PORT), "--control-port", String(CONTROL_PORT), "--token", token,
          "--log", "/out/fixture-log.jsonl", "--store", "/out/store",
        ]),
        "Fixtureserver",
      );
      if (!(await poll(() => exec(fx, ["node", "-e", httpProbe(CONTROL_PORT, "GET", "/__health", 200)]), FIXTURE_READY_TIMEOUT_MS, ctl.signal))) {
        throw new InfraError(`Fixtureserver nicht bereit (GET /__health auf ${CONTROL_PORT})`);
      }

      // 4. Bewertungsinstanz: frischer n8n-Container ohne Proxy
      await okOrThrow(
        run([
          "run", "-d", "--name", n8n, ...labels, "--label", "t01.role=n8n-eval", ...hardening, "--network", net,
          "--pids-limit", "512", "--memory", "2g", "--cpus", "2", "--tmpfs", "/tmp:rw,nosuid,nodev,size=128m",
          "--tmpfs", "/home/node/.n8n:rw,nosuid,nodev,size=256m,uid=1000,gid=1000", "--tmpfs", "/home/node/.cache:rw,nosuid,nodev,size=64m,uid=1000,gid=1000",
          ...Object.entries(n8nEnv()).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
          "--entrypoint", "sleep", this.opts.n8nImage ?? N8N_IMAGE, "2147483647",
        ]),
        "n8n-Container",
      );
      const credential = [{ id: build.placeholders.credential, name: build.placeholders.credential, type: "httpHeaderAuth", data: { name: "Authorization", value: `Bearer ${token}` } }];
      const cred = await exec(n8n, ["sh", "-c", 'cat > /tmp/t01-cred.json && n8n import:credentials --input=/tmp/t01-cred.json; rc=$?; rm -f /tmp/t01-cred.json; exit $rc'], JSON.stringify(credential));
      if (cred.code !== 0) throw new InfraError(`Credential-Import fehlgeschlagen: ${redact(cred.stderr).slice(-300)}`);

      if (prepared) {
        const imp = await exec(n8n, ["sh", "-c", 'cat > /tmp/t01-wf.json && n8n import:workflow --input=/tmp/t01-wf.json; rc=$?; rm -f /tmp/t01-wf.json; exit $rc'], prepared.json);
        rec.import = imp.code === 0 ? { status: "ok", message: null } : { status: "failed", message: tail(redact(imp.stderr || imp.stdout.toString("utf8"))) };
        if (rec.import.status === "ok") {
          const pub = await exec(n8n, ["n8n", "publish:workflow", `--id=${WORKFLOW_ID}`]);
          rec.publish = pub.code === 0 ? { status: "ok", message: null } : { status: "failed", message: tail(redact(pub.stderr || pub.stdout.toString("utf8"))) };
        }
      }
      // 5. Start; Bereitschaft von n8n selbst getrennt von der Webhook-Registrierung prüfen
      await run(["exec", "-d", n8n, "sh", "-c", "n8n start > /tmp/n8n.log 2>&1"]);
      if (!(await poll(() => exec(n8n, ["node", "-e", httpProbe(N8N_PORT, "GET", "/healthz", 200)]), Math.min(READY_TIMEOUT_MS, left()), ctl.signal))) {
        if (ctl.signal.aborted) throw new DeadlineError();
        rec.start = { status: "failed", message: "n8n nicht bereit" };
        throw new InfraError("n8n-Bewertungsinstanz nicht bereit (healthz)");
      }
      rec.start = { status: "ok", message: null };
      if (rec.publish.status === "ok" && prepared?.webhookPath) {
        rec.webhook.registered = await poll(() => exec(n8n, ["node", "-e", webhookPreflight(prepared!.webhookPath!)]), Math.min(WEBHOOK_REGISTER_TIMEOUT_MS, left()), ctl.signal);
        if (!rec.webhook.registered) rec.webhook.problem = "Webhook nicht registriert";
      }

      if (rec.webhook.registered) await this.opts.probe?.({ n8n, services: fx, network: net });

      // 6. Fälle in der Reihenfolge von cases.json, vor jedem genau ein Reset; den Store fasst der Runner nicht an
      if (rec.webhook.registered) {
        for (const [i, c] of cases.cases.entries()) {
          if (ctl.signal.aborted || left() <= 0) break;
          const reset = await exec(fx, ["node", "-e", httpProbe(CONTROL_PORT, "POST", `/__reset/${c.case_id}`, 2)]);
          if (reset.code !== 0) throw new InfraError(`Reset für ${c.case_id} fehlgeschlagen`);
          const t = performance.now();
          const timeoutMs = Math.min(c.timeout_seconds * 1000, left());
          const r = await exec(n8n, ["node", "-e", webhookCall(prepared!.webhookPath!, timeoutMs)], JSON.stringify(c.payload ?? null));
          const parsed = safeJson(r.stdout.toString("utf8")) as { status?: number | null; body?: string; type?: string | null; timeout?: boolean } | null;
          rec.cases[i] = {
            case_id: c.case_id,
            status: parsed?.timeout ? "timeout" : parsed && typeof parsed.status === "number" ? "done" : ctl.signal.aborted ? "not_run" : "error",
            http_status: typeof parsed?.status === "number" ? parsed.status : null,
            content_type: typeof parsed?.type === "string" ? parsed.type.slice(0, 200) : null,
            duration_ms: Math.round(performance.now() - t),
            response: parsed?.body !== undefined ? redact(String(parsed.body)).slice(0, MAX_RESPONSE_CHARS) : redact(r.stderr).slice(0, 500) || null,
          };
        }
      }
      if (rec.import.status !== "ok" || rec.publish.status !== "ok" || !rec.webhook.registered || rec.cases.some((c) => c.status === "error" || c.status === "timeout")) {
        rec.n8n_log_tail = await logTail(exec, n8n, redact);
      }
    } catch (e) {
      if (e instanceof DeadlineError || ctl.signal.aborted) {
        outcome = ctx.signal.aborted ? { kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" } : { kind: "completed" };
      } else {
        rec.infra_error = redact((e as Error).message).slice(0, 300);
        outcome = { kind: "infra_error", reason: `Ausführung: ${rec.infra_error}` };
        rec.n8n_log_tail ??= await logTail(exec, n8n, redact, AbortSignal.timeout(10_000));
      }
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onTrialAbort);
      await run(["rm", "-f", n8n, fx]).catch(() => {});
      await run(["network", "rm", net]).catch(() => {});
      rec.run_ms = Math.round(performance.now() - t0);
      // 7. Ergebnis für den Grader; Token nie in Dateien
      await mkdir(execDir, { recursive: true });
      await writeFile(join(execDir, "run.json"), `${JSON.stringify(rec, null, 2)}\n`);
      await copyRedacted(join(outDir, "fixture-log.jsonl"), join(execDir, "fixture-log.jsonl"), redact);
      if (await exists(join(outDir, "store"))) await cp(join(outDir, "store"), join(execDir, "store"), { recursive: true, verbatimSymlinks: true });
      else await mkdir(join(execDir, "store"), { recursive: true });
      ctx.reportDiagnostics?.({ execution: { cases: rec.cases.length, done: rec.cases.filter((c) => c.status === "done").length, import: rec.import.status, webhook_registered: rec.webhook.registered, run_ms: rec.run_ms } });
    }
    return outcome;
  }
}

class InfraError extends Error {}
class DeadlineError extends Error {}

async function okOrThrow(p: Promise<{ code: number | null; stderr: string }>, what: string): Promise<void> {
  const r = await p;
  if (r.code !== 0) throw new InfraError(`${what}: ${r.stderr.trim().slice(-300)}`);
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Liest das Artefakt nur als reguläre Datei innerhalb des Arbeitsordners (kein Symlink unterhalb des Ordners); vermerkt Probleme im Protokoll. */
async function readArtifact(workDir: string, artifact: string, rec: N8nExecutionRun): Promise<string | null> {
  // Arbeitsordner selbst auflösen: Symlinks oberhalb (z. B. /var → /private/var auf macOS) sind erlaubt, darunter nicht
  const root = await realpath(workDir);
  const p = normalize(join(root, artifact));
  if (!p.startsWith(root + sep)) {
    rec.artifact.problem = "Pfad außerhalb des Arbeitsordners";
    return null;
  }
  let st;
  try {
    st = await lstat(p);
  } catch {
    rec.artifact.problem = "Datei fehlt";
    return null;
  }
  if (!st.isFile() || (await realpath(p)) !== p) {
    rec.artifact.problem = "keine reguläre Datei";
    return null;
  }
  if (st.size > 1_000_000) {
    rec.artifact.problem = "größer als 1 MB";
    return null;
  }
  const buf = await readFile(p);
  rec.artifact.present = true;
  rec.artifact.sha256 = createHash("sha256").update(buf).digest("hex");
  return buf.toString("utf8");
}

/**
 * Umgebungsbindung für die Bewertungsinstanz: Platzhalter ersetzen, feste ID. Ungültiges JSON oder fehlender
 * Webhook sind Befunde für den Grader, kein Abbruch. Gibt null zurück, wenn nichts importierbar ist.
 */
export function prepareEvaluationWorkflow(text: string, placeholder: string, rec: N8nExecutionRun): { json: string; webhookPath: string | null } | null {
  let wf: { nodes?: Array<{ type?: string; parameters?: Record<string, unknown> }> } & Record<string, unknown>;
  try {
    wf = JSON.parse(text.split(placeholder).join(SERVICES_BASE_URL));
  } catch (e) {
    rec.import = { status: "failed", message: `kein gültiges JSON: ${(e as Error).message.slice(0, 200)}` };
    return null;
  }
  if (!wf || typeof wf !== "object" || Array.isArray(wf)) {
    rec.import = { status: "failed", message: "kein Workflow-Objekt" };
    return null;
  }
  const hooks = (Array.isArray(wf.nodes) ? wf.nodes : []).filter((n) => n?.type === WEBHOOK_TYPE);
  let webhookPath: string | null = null;
  if (hooks.length !== 1) rec.webhook.problem = `genau ein Webhook-Node erwartet, gefunden: ${hooks.length}`;
  else {
    const path = hooks[0]!.parameters?.path;
    if (typeof path !== "string" || !/^[A-Za-z0-9/_:-]+$/.test(path)) rec.webhook.problem = "Webhook-Pfad fehlt oder ist ungültig";
    else webhookPath = path;
    if (hooks[0]!.parameters?.responseMode !== "lastNode") rec.webhook.problem = 'Webhook antwortet nicht im Modus "lastNode"';
    if (hooks[0]!.parameters?.httpMethod !== "POST") rec.webhook.problem = "Webhook-Methode ist nicht POST";
  }
  rec.webhook.path = webhookPath;
  // Nur bei sauberem Webhook werden Fälle ausgeführt; der Import läuft trotzdem (C1 bewertet die Importierbarkeit)
  if (rec.webhook.problem) webhookPath = null;
  return { json: JSON.stringify({ ...wf, id: WORKFLOW_ID }), webhookPath };
}

/** node -e: HTTP-Anfrage an 127.0.0.1; Exit 0 bei erwartetem Status (Zahl) oder Statusklasse (einstellig, z. B. 2 = 2xx). */
export function httpProbe(port: number, method: string, path: string, expect: number): string {
  const check = expect < 10 ? `Math.floor(r.statusCode/100)===${expect}` : `r.statusCode===${expect}`;
  return `require('http').request({host:'127.0.0.1',port:${port},path:${JSON.stringify(path)},method:'${method}',timeout:5000},r=>{r.resume();process.exit(${check}?0:1)}).on('error',()=>process.exit(1)).on('timeout',function(){this.destroy();process.exit(1)}).end()`;
}

function webhookPreflight(path: string): string {
  return [
    `require('http').request({host:'127.0.0.1',port:${N8N_PORT},path:${JSON.stringify(`/webhook/${path}`)},method:'OPTIONS',`,
    "headers:{origin:'http://t01','access-control-request-method':'POST'}},",
    "r=>process.exit(r.statusCode===204&&String(r.headers['access-control-allow-methods']||'').includes('POST')?0:1))",
    ".on('error',()=>process.exit(1)).end()",
  ].join("");
}

/** node -e: POST des Fallpayloads (stdin) an den Webhook, mit Zeitlimit; Ausgabe {status, type, body} oder {timeout:true}. */
export function webhookCall(path: string, timeoutMs: number): string {
  return [
    "const http=require('http');let i='';process.stdin.on('data',c=>i+=c);process.stdin.on('end',()=>{",
    `const req=http.request({host:'127.0.0.1',port:${N8N_PORT},path:${JSON.stringify(`/webhook/${path}`)},method:'POST',headers:{'content-type':'application/json'}},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{process.stdout.write(JSON.stringify({status:r.statusCode,type:r.headers['content-type']??null,body:b}));process.exit(0)})});`,
    `const t=setTimeout(()=>{process.stdout.write(JSON.stringify({timeout:true}));process.exit(0)},${Math.max(1, Math.round(timeoutMs))});`,
    "req.on('error',e=>{clearTimeout(t);process.stdout.write(JSON.stringify({status:null,body:String(e)}));process.exit(0)});req.end(i);});",
  ].join("");
}

async function poll(probe: () => Promise<{ code: number | null }>, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  const end = performance.now() + timeoutMs;
  while (performance.now() < end && !signal.aborted) {
    if ((await probe()).code === 0) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function logTail(exec: (c: string, cmd: string[], input?: string, signal?: AbortSignal) => Promise<{ stdout: Buffer }>, n8n: string, redact: (s: string) => string, signal?: AbortSignal): Promise<string | null> {
  const r = await exec(n8n, ["sh", "-c", "tail -n 40 /tmp/n8n.log 2>/dev/null"], undefined, signal ?? AbortSignal.timeout(10_000));
  const s = redact(r.stdout.toString("utf8")).slice(-4000);
  return s || null;
}

function tail(s: string): string {
  return s.trim().split("\n").slice(-8).join(" | ").slice(0, 1500);
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

async function copyRedacted(from: string, to: string, redact: (s: string) => string): Promise<void> {
  try {
    await writeFile(to, redact(await readFile(from, "utf8")));
  } catch {
    await writeFile(to, "");
  }
}
