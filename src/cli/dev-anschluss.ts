import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { FxRate, RoutePrice } from "../../contracts/index.ts";
import { Ledger } from "../accounting/ledger.ts";
import { nanoToUsd } from "../accounting/money.ts";
import { reconcileWithBackoff } from "../accounting/reconcile.ts";
import { normalizeOpenRouterGeneration } from "../accounting/usage.ts";
import { createPiTrialSession } from "../pi/trial-session.ts";
import { ModelProxy } from "../proxy/server.ts";
import { buildReport, writeReport } from "../reporting/report.ts";
import { prepareTrialDir, TrialSandbox } from "../sandbox/trial-sandbox.ts";
import { DEV_ANSCHLUSS_TASK } from "./dev-anschluss-task.ts";
import { readProviderKey } from "./read-provider-key.ts";

/**
 * Etappe A.4: echte Anschlussprüfung, genau ein Trial. Nur nach ausdrücklicher Freigabe starten
 * (CONTRIBUTING: bewusst ausgelöstes Experiment mit eigenem Kostenbuch, nie Teil eines Softwaretests).
 *
 *   npx tsx src/cli/dev-anschluss.ts --key-file ../.env --model <openrouter-modell>
 *
 * Ablauf: Tarif über /models (ohne Schlüssel) → Stopp, wenn das Modell fehlt oder nicht kostenlos ist →
 * Kostenbuch mit Budgetgrenze → Proxy (einziger Ort des Schlüssels) → Sandbox → ein Pi-Auftrag →
 * Nachführung offener Requests → Abgleich über /generation → Offline-Bericht in runs/<id>/.
 */

const OPENROUTER = "https://openrouter.ai/api/v1";
// Abrufabstände für den Abgleich über /generation, zusammen etwa 110 s (SPEC, Punkt 10)
const VERIFY_DELAYS_MS = [0, 5_000, 15_000, 30_000, 60_000];

/** Grenzen des Dev-Experiments (Plan A.4). */
const LIMITS = {
  // Budgetgrenze höchstens 2 EUR; Kandidat und Setup darunter, Judges nicht beteiligt
  budget_eur: { candidate: 1.5, judge: 0, setup: 0.25, max_total: 2 },
  // Konservativ: 1 EUR je USD ergibt die kleinere USD-Grenze; bei einem kostenlosen Modell ohne Wirkung auf Kosten
  fx: { eur_per_usd: 1, source: "Dev-Anschluss A.4: fester konservativer Kurs" },
  trial: { max_requests: 6, max_input_tokens: 60_000, max_output_tokens: 8_000, minutes: 5 },
  // Höchstens ein Session-Retry
  retry: { maxRetries: 1, baseDelayMs: 2_000 },
};

const TASK = DEV_ANSCHLUSS_TASK;

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { "key-file": { type: "string" }, model: { type: "string" }, out: { type: "string" } } });
  const model = values.model;
  if (!values["key-file"] || !model) {
    console.error("Aufruf: dev-anschluss.ts --key-file <pfad> --model <openrouter-modell> [--out runs]");
    return 64;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runId = `a4-${stamp}`;
  const outDir = resolve(values.out ?? "runs", runId);
  await mkdir(outDir, { recursive: true });

  // 1. Tarif (öffentlicher Endpunkt, ohne Schlüssel)
  const models = (await (await fetch(`${OPENROUTER}/models`)).json()) as { data: any[] };
  const entry = models.data.find((m) => m.id === model);
  if (!entry) return stop(outDir, `Modell ${model} nicht in /models gefunden`);
  await writeFile(join(outDir, "model.json"), `${JSON.stringify(entry, null, 2)}\n`);
  const p = entry.pricing ?? {};
  const perTok = (v: unknown) => (v === undefined || v === null ? 0 : Number(v));
  const price = RoutePrice.parse({
    currency: "USD",
    unit: "per_token",
    input: perTok(p.prompt),
    output: perTok(p.completion),
    cache_read: p.input_cache_read !== undefined ? perTok(p.input_cache_read) : undefined,
    cache_write: p.input_cache_write !== undefined ? perTok(p.input_cache_write) : undefined,
    request_fee: perTok(p.request),
    source: `${OPENROUTER}/models`,
    retrieved_at: new Date().toISOString(),
  });
  if ([price.input, price.output, price.request_fee, price.cache_read ?? 0, price.cache_write ?? 0].some((v) => !(v === 0))) {
    return stop(outDir, `Modell ${model} ist laut /models nicht kostenlos`);
  }
  await writeFile(join(outDir, "price.json"), `${JSON.stringify(price, null, 2)}\n`);

  // 2. Kostenbuch und Trial
  const fx = FxRate.parse({ ...LIMITS.fx, retrieved_at: new Date().toISOString() });
  const experimentId = `dev-${runId}`;
  const ledger = new Ledger(join(outDir, "ledger.sqlite"));
  ledger.ensureExperiment({ experiment_id: experimentId, budget_eur: LIMITS.budget_eur, eur_per_usd: fx.eur_per_usd, fx_source: fx.source });
  const trialId = "a4-pi-1";
  ledger.registerTrial({
    trial_id: trialId,
    experiment_id: experimentId,
    run_id: runId,
    task_id: "dev-anschluss",
    role: "candidate",
    model,
    max_requests: LIMITS.trial.max_requests,
    max_input_tokens: LIMITS.trial.max_input_tokens,
    max_output_tokens: LIMITS.trial.max_output_tokens,
    deadline_ms: Date.now() + LIMITS.trial.minutes * 60_000,
  });

  // 3. Schlüssel nur in die Proxy-Konfiguration
  const apiKey = await readProviderKey(resolve(values["key-file"]));
  // Profil: thinking standard ohne festen Effort; der Proxy übersetzt Pis reasoning_effort (SPEC 9)
  const proxy = new ModelProxy({ ledger, upstream: { baseUrl: OPENROUTER, apiKey }, price, tokenizerFactor: 1.5, thinking: { mode: "standard" } });
  const proxyUrl = await proxy.listen();
  const token = proxy.issueCredential(trialId);

  const events = { retries: 0, toolCalls: [] as string[] };
  let sandbox: TrialSandbox | undefined;
  let status: "passed" | "failed" | "infra_error" = "infra_error";
  let summe: string | null = null;
  let lastText: string | null = null;
  let error: string | null = null;
  const t0 = Date.now();
  try {
    const srcDir = join(outDir, "inputs");
    await mkdir(srcDir);
    await writeFile(join(srcDir, "zahlen.txt"), TASK.input);
    const trialRoot = join(outDir, "trials");
    await mkdir(trialRoot);
    const trialDir = await prepareTrialDir(trialRoot, trialId, [{ from: join(srcDir, "zahlen.txt") }]);
    sandbox = await TrialSandbox.create({ trialId, trialDir, proxyPort: Number(new URL(proxyUrl).port) });

    const reasoning = Array.isArray(entry.supported_parameters) && entry.supported_parameters.includes("reasoning");
    const pi = await createPiTrialSession({
      proxyBaseUrl: proxyUrl,
      token,
      trialMaxOutputTokens: LIMITS.trial.max_output_tokens,
      executor: sandbox.executor,
      systemPrompt: TASK.system,
      model: { reasoning, ...(entry.context_length ? { contextWindow: entry.context_length } : {}) },
      thinkingLevel: "medium", // Thinking ist Standard (Konzept); greift nur, wenn das Modell es unterstützt
      retry: LIMITS.retry,
    });
    pi.session.subscribe((e: any) => {
      if (e.type === "auto_retry_start") events.retries++;
      if (e.type === "tool_execution_start") events.toolCalls.push(e.toolName ?? "?");
    });
    try {
      await pi.session.prompt(TASK.prompt);
      lastText = pi.session.getLastAssistantText() ?? null;
    } finally {
      await pi.dispose();
    }
    summe = await sandbox.executor.readFile("/work/summe.txt").then((b) => b.toString("utf8").trim(), () => null);
    status = summe === TASK.expected ? "passed" : "failed";
  } catch (e) {
    error = (e as Error).message;
  } finally {
    await sandbox?.destroy();
    proxy.revokeCredential(token);
    await proxy.close();
  }
  const durationMs = Date.now() - t0;

  // 4. Nachführung offener Requests, dann Abgleich aller Generationen über /generation
  const reconcile = await reconcileWithBackoff(ledger, experimentId, { baseUrl: OPENROUTER, apiKey }, price);
  const abgleich = [];
  for (const row of ledger.listRequests(experimentId)) {
    let gen = null;
    // Je Versuch HTTP-Status und Antwortform (nur Feldnamen, keine Werte) für die Fehlersuche (SPEC 10)
    const attempts: Array<{ attempt: number; http_status: number | null; content_type: string | null; shape: unknown; error: string | null }> = [];
    if (row.generation_id) {
      for (let attempt = 1; attempt <= VERIFY_DELAYS_MS.length && !gen; attempt++) {
        const delay = VERIFY_DELAYS_MS[attempt - 1]!;
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        try {
          const r = await fetch(`${OPENROUTER}/generation?id=${encodeURIComponent(row.generation_id)}`, { headers: { authorization: `Bearer ${apiKey}` } });
          const text = await r.text();
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* keine JSON-Antwort: Form bleibt null */
          }
          attempts.push({ attempt, http_status: r.status, content_type: r.headers.get("content-type"), shape: shapeOf(json), error: null });
          if (r.ok) gen = normalizeOpenRouterGeneration(json);
        } catch (e) {
          attempts.push({ attempt, http_status: null, content_type: null, shape: null, error: (e as Error).name });
        }
      }
    }
    const ledgerSide = { input_tokens: row.input_tokens, output_tokens: row.output_tokens, reasoning_tokens: row.reasoning_tokens, cost_usd: row.cost_nano === null ? null : nanoToUsd(row.cost_nano) };
    abgleich.push({
      request_id: row.request_id,
      generation_id: row.generation_id,
      status: row.status,
      ledger: ledgerSide,
      generation: gen,
      attempts,
      tokens_match: gen ? gen.input_tokens === row.input_tokens && gen.output_tokens === row.output_tokens : null,
    });
  }
  await writeFile(join(outDir, "abgleich.json"), `${JSON.stringify({ reconcile, rows: abgleich }, null, 2)}\n`);

  // 5. Offline-Bericht
  const pkg = JSON.parse(await readFile(resolve("package.json"), "utf8"));
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const report = buildReport(
    ledger,
    experimentId,
    {
      runner_version: pkg.version,
      runner_commit: commit,
      suite: { suite_id: "keine-suite", suite_version: "0.0.0", package_sha256: "0".repeat(64), provenance: { mode: "dev_unreleased", path: "Dev-Anschluss A.4 ohne Suite" } },
      profile_id: "dev-anschluss-a4",
      model,
      price,
      fx,
      generated_at: new Date().toISOString(),
    },
    { [trialId]: status },
  );
  await writeReport(outDir, report);
  ledger.close();

  const summary = {
    run_id: runId,
    out_dir: outDir,
    model,
    status,
    error,
    summe,
    last_text: lastText,
    duration_ms: durationMs,
    retries: events.retries,
    tool_calls: events.toolCalls,
    requests: report.requests.map((r) => ({ status: r.status, generation_id: r.generation_id, in: r.input_tokens, out: r.output_tokens, reasoning: r.reasoning_tokens, cost_usd: r.cost_nano === null ? null : nanoToUsd(r.cost_nano), cost_source: r.cost_source, dropped: r.dropped_params, error: r.error })),
    abgleich: abgleich.map((a) => ({ generation_id: a.generation_id, tokens_match: a.tokens_match, http_status: a.attempts.map((x) => x.http_status), generation: a.generation })),
    budget_total: report.budget.total,
  };
  await writeFile(join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
  return status === "passed" ? 0 : 1;
}

/** Form einer JSON-Antwort: Feldnamen und Typen, keine Werte (eine Ebene unter `data`/`error`). */
function shapeOf(v: unknown): unknown {
  if (v === null || typeof v !== "object") return v === null ? null : typeof v;
  if (Array.isArray(v)) return ["array"];
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, (k === "data" || k === "error") && x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).map(([k2, y]) => [k2, y === null ? "null" : typeof y])) : x === null ? "null" : typeof x]),
  );
}

async function stop(outDir: string, reason: string): Promise<number> {
  await writeFile(join(outDir, "stop.txt"), `${reason}\n`);
  console.error(`STOPP: ${reason}`);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    // Nur die Meldung, keine Objekte mit Konfiguration
    console.error(`Fehler: ${(e as Error).message}`);
    process.exit(1);
  },
);
