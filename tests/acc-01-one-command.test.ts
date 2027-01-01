// Abnahmetest 1 (C.4/R4): Ein Befehl startet alle sieben Aufgaben. Simuliert ohne Docker: `runEval` wie
// `npm run eval -- --profile <name> …`, Fixture-Manifest mit sieben Platzhalteraufgaben über alle vier
// Ausführungswege, Adapter und Grader-Runner simuliert. Fehlt ein Adapter oder ein Grader-Image, startet keiner.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskEntry } from "../contracts/index.ts";
import { Ledger } from "../src/accounting/ledger.ts";
import { DEFAULT_PROFILES_DIR, type EvalDeps, resolveProfilePath, runEval } from "../src/cli/eval-run.ts";
import type { AdapterOutcome, Runtime, TaskAdapter, TrialContext } from "../src/controller/screen.ts";
import type { GraderRunner } from "../src/grading/suite-grader.ts";
import { GraderImageMissing } from "../src/sandbox/grader-images.ts";
import { sha256File } from "../src/suite/package-hash.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";

const SUITE_MINI = resolve(import.meta.dirname, "fixtures/suite-mini");
const N8N_BUILD = resolve(import.meta.dirname, "fixtures/n8n-build");
const MODEL = "author/model-a";

// Konzept 4.1: A1 n8n, A2–A4 Pi (A4 mit begrenzten Werkzeugen), A5–A6 Pi im Container (A5 mit browser-Grader), A7 Pi + n8n
const PLAN: Array<{ id: string; runtime: Runtime; area: TaskEntry["area"]; extra?: Partial<TaskEntry> }> = [
  { id: "A1", runtime: "n8n", area: "knowledge_work" },
  { id: "A2", runtime: "pi", area: "knowledge_work" },
  { id: "A3", runtime: "pi", area: "knowledge_work" },
  { id: "A4", runtime: "pi", area: "knowledge_work", extra: { tools: ["read", "write", "edit"] } },
  { id: "A5", runtime: "pi_container", area: "technical" },
  { id: "A6", runtime: "pi_container", area: "technical" },
  { id: "A7", runtime: "pi_n8n", area: "technical" },
];

class RecordingAdapter implements TaskAdapter {
  readonly tasks: string[] = [];
  async run(ctx: TrialContext): Promise<AdapterOutcome> {
    this.tasks.push(ctx.task.task_id);
    await writeFile(join(ctx.workDir, "ergebnis.txt"), "ok\n");
    return { kind: "completed" };
  }
}

/** Grader-Runner ohne Docker: schreibt eine volle grade.json (10 Kriterien je 2 Punkte). */
const graderRunner: GraderRunner = {
  async run(spec) {
    await writeFile(join(spec.outDir, spec.outFile ?? "grade.json"), JSON.stringify({ grade_version: 1, task_id: spec.taskId, criteria: Array.from({ length: 10 }, (_, i) => ({ id: `C${i + 1}`, points: 2, method: "platzhalter", evidence: "-" })), critical_flags: [] }));
    return { code: 0, timedOut: false, stderrTail: "" };
  },
};

let dir: string;
let suiteDir: string;
let profilesDir: string;
let fake: FakeOpenRouter;
let adapters: Record<Runtime, RecordingAdapter>;
let out: string[];
let errs: string[];
let imageKinds: string[][];

async function buildSuite(): Promise<void> {
  await cp(SUITE_MINI, suiteDir, { recursive: true });
  await mkdir(join(suiteDir, "workflows"), { recursive: true });
  await writeFile(join(suiteDir, "workflows", "a1.json"), '{"nodes":[],"connections":{}}\n');
  for (const f of ["allowed-nodes.json", "cases.json", "fixture-server.mjs"]) await cp(join(N8N_BUILD, f), join(suiteDir, f));
  const ref = async (path: string) => ({ path, sha256: await sha256File(join(suiteDir, path)) });
  const base = JSON.parse(await readFile(join(SUITE_MINI, "manifest.json"), "utf8"));
  const template = base.tasks[0];
  base.tasks = [];
  for (const p of PLAN) {
    const t: Record<string, unknown> = { ...template, task_id: p.id, title: `Platzhalter ${p.id}`, runtime: p.runtime, area: p.area, inputs: [], ...p.extra };
    if (p.runtime === "n8n") t.workflow = await ref("workflows/a1.json");
    if (p.id === "A5") t.graders = [{ kind: "deterministic", entrypoint: "graders/a5.mjs", timeout_seconds: 60, image: "browser" }];
    if (p.runtime === "pi_n8n") {
      t.limits = { max_minutes: 10, max_requests: 20, max_input_tokens: 120_000, max_output_tokens: 30_000 };
      t.n8n_build = {
        artifact: "workflow.json", allowlist: await ref("allowed-nodes.json"), validator_max_calls: 5, build_minutes: 6, run_minutes: 4,
        placeholders: { base_url: "__T01_SERVICES_BASE_URL__", credential: "t01-services" },
        fixture_server: { entrypoint: "fixture-server.mjs", cases: await ref("cases.json") },
      };
    }
    base.tasks.push(t);
  }
  await writeFile(join(suiteDir, "manifest.json"), JSON.stringify(base, null, 2));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-acc01-"));
  suiteDir = join(dir, "suite");
  profilesDir = join(dir, "profiles");
  await buildSuite();
  fake = new FakeOpenRouter();
  const baseUrl = await fake.start();
  // sehr niedriger Preis, damit der Worst-Case-Plan aller sieben Aufgaben ins Beispielbudget passt
  fake.models = [{ id: MODEL, context_length: 200_000, pricing: { prompt: "0.0000001", completion: "0.0000004" } }];
  const example = await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8");
  await mkdir(profilesDir, { recursive: true });
  await writeFile(join(profilesDir, "test-kandidat.yaml"), example.replace("profile_id: candidate-example", "profile_id: test-kandidat").replace("https://openrouter.ai/api/v1", baseUrl).replace("author/model-version", MODEL));
  adapters = { n8n: new RecordingAdapter(), pi: new RecordingAdapter(), pi_container: new RecordingAdapter(), pi_n8n: new RecordingAdapter() };
  out = [];
  errs = [];
  imageKinds = [];
});
afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});

const argv = (...extra: string[]) => ["--profile", "test-kandidat", "--profiles-dir", profilesDir, "--suite", suiteDir, "--dev", "--fx-eur-per-usd", "0.9", "--fx-source", "Test", "--out", join(dir, "runs"), ...extra];
const deps = (over: Partial<EvalDeps> = {}): EvalDeps => ({
  adapters,
  resolveImages: async (kinds) => (imageKinds.push([...kinds].sort()), Object.fromEntries(kinds.map((k) => [k, { kind: k, ref: `test-${k}`, image_id: null }]))),
  graderRunner: () => graderRunner,
  runner: { version: "0.0.0", commit: "c".repeat(40) },
  env: { OPENROUTER_API_KEY: "sk-test-not-real" },
  log: (s) => out.push(s),
  err: (s) => errs.push(s),
  ...over,
});
const allTasks = () => Object.values(adapters).flatMap((a) => a.tasks);

describe("Abnahmetest 1: ein Befehl startet alle sieben Aufgaben", () => {
  it("Profilname statt Pfad: sieben Trials über alle vier Ausführungswege, alle bewertet", async () => {
    expect(await runEval(argv(), deps())).toBe(0);
    expect(errs).toEqual([]);
    expect(adapters.n8n.tasks).toEqual(["A1"]);
    expect(adapters.pi.tasks).toEqual(["A2", "A3", "A4"]);
    expect(adapters.pi_container.tasks).toEqual(["A5", "A6"]);
    expect(adapters.pi_n8n.tasks).toEqual(["A7"]);
    expect(imageKinds).toEqual([["browser", "node"]]);
    const summary = JSON.parse(out.at(-1)!);
    expect(summary.started).toBe(true);
    const results = JSON.parse(await readFile(join(summary.out_dir, "results.json"), "utf8"));
    const trials = results.trials as Array<{ task_id: string; status: string }>;
    expect(trials.map((t) => t.task_id)).toEqual(["A1", "A2", "A3", "A4", "A5", "A6", "A7"]);
    expect(new Set(trials.map((t) => t.status))).toEqual(new Set(["passed"]));
    // Keine Modellanfragen: die Adapter sind simuliert, der Provider sah nur den Modellkatalog
    expect(fake.completionCount).toBe(0);
  });

  it("Abnahmetest 15: derselbe Lauf schreibt automatisch die Pflichtausgabe, getrennt nach Bereichen", async () => {
    expect(await runEval(argv(), deps())).toBe(0);
    const outDir = JSON.parse(out.at(-1)!).out_dir as string;
    for (const f of ["results.json", "report.json", "requests.csv", "summary.csv", "report.md", "report.html", "publication.json"]) {
      await expect(readFile(join(outDir, f)), f).resolves.toBeTruthy();
    }
    const pub = JSON.parse(await readFile(join(outDir, "publication.json"), "utf8"));
    expect(pub.render_error).toBeNull();
    for (const [k, v] of Object.entries(pub.render_checks)) if (typeof v === "object") expect(v, k).toMatchObject({ ok: true });
    const charts = pub.files.map((f: { path: string }) => f.path).filter((p: string) => p.startsWith("charts/"));
    expect(charts).toHaveLength(12); // je Bereich Ergebnis, Dauer, Kosten als SVG und PNG
    const csv = (await readFile(join(outDir, "summary.csv"), "utf8")).trim().split("\n");
    expect(csv.slice(1).map((l) => l.split(",")[0])).toEqual(["knowledge_work", "knowledge_work", "knowledge_work", "knowledge_work", "technical", "technical", "technical"]);
    expect(pub).toMatchObject({ coverage_complete: true, validity: { quality: "final", cost: "final" }, warnings: expect.arrayContaining(["unveröffentlichter Suitestand, nicht zur Veröffentlichung"]) });
  });

  it("fehlt ein Adapter (hier pi_n8n), startet keine Aufgabe", async () => {
    const { pi_n8n: _ohne, ...rest } = adapters;
    const code = await runEval(argv(), deps({ adapters: rest }));
    expect(code).toBe(3);
    expect(allTasks()).toEqual([]);
    expect(JSON.parse(out.at(-1)!).started).toBe(false);
  });

  it("fehlt ein Grader-Image, startet keine Aufgabe", async () => {
    const code = await runEval(argv(), deps({ resolveImages: async () => { throw new GraderImageMissing("Grader-Image browser fehlt (test)"); } }));
    expect(code).toBe(3);
    expect(errs.join("\n")).toContain("nicht gestartet: Grader-Image browser fehlt");
    expect(allTasks()).toEqual([]);
  });

  it("ungültiges Kursdatum: Abbruch vor jedem Request (v0.4.0, --fx-date)", async () => {
    expect(await runEval(argv("--fx-date", "01.01.2027"), deps())).toBe(64);
    expect(errs.join("\n")).toContain("--fx-date ein Datum der Form JJJJ-MM-TT");
    expect(allTasks()).toEqual([]);
    expect(fake.requests.filter((r) => r.path?.includes("chat/completions"))).toEqual([]);
  });

  it("gültiges Kursdatum steht im Manifest des Laufs", async () => {
    expect(await runEval(argv("--fx-date", "2027-01-01", "--task", "A2"), deps())).toBe(0);
    const runDir = JSON.parse(out.at(-1)!).out_dir;
    expect(JSON.parse(await readFile(join(runDir, "report.json"), "utf8")).manifest.fx).toMatchObject({ eur_per_usd: 0.9, rate_date: "2027-01-01" });
  });

  it("unbekannter Profilname: Abbruch vor allem anderen, mit Pfad in der Meldung", async () => {
    const code = await runEval(["--profile", "gibt-es-nicht", "--profiles-dir", profilesDir, ...argv().slice(4)], deps());
    expect(code).toBe(64);
    expect(errs[0]).toBe(`Profil nicht gefunden: ${join(profilesDir, "gibt-es-nicht.yaml")}`);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("--profile: Name oder Pfad (Entscheidung F3)", () => {
  it("Name → <profiles-dir>/<name>.yaml, Standard ../profiles vom Runnerordner; Pfade bleiben Pfade", () => {
    expect(resolveProfilePath("b4a-minimax", "/x/profiles")).toBe("/x/profiles/b4a-minimax.yaml");
    expect(resolveProfilePath("b4a-minimax")).toBe(join(DEFAULT_PROFILES_DIR, "b4a-minimax.yaml"));
    expect(DEFAULT_PROFILES_DIR).toBe(resolve(import.meta.dirname, "..", "..", "profiles"));
    expect(resolveProfilePath("../profiles/b4a.yaml")).toBe(resolve("../profiles/b4a.yaml"));
    expect(resolveProfilePath("b4a.yaml")).toBe(resolve("b4a.yaml"));
  });
});

/** Adapter, der wie Pi einen Modellrequest über den Proxy stellt und danach normal endet. */
class ProxyCallingAdapter implements TaskAdapter {
  readonly tasks: string[] = [];
  readonly statuses: number[] = [];
  async run(ctx: TrialContext): Promise<AdapterOutcome> {
    this.tasks.push(ctx.task.task_id);
    const r = await fetch(`${ctx.proxyBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` },
      body: JSON.stringify({ model: "egal", messages: [{ role: "user", content: "Hallo" }], max_tokens: 100 }),
    });
    this.statuses.push(r.status);
    await r.text();
    await writeFile(join(ctx.workDir, "ergebnis.txt"), "unvollständig\n");
    return { kind: "completed" };
  }
}

describe("Provider lehnt den Zugang ab (Befund qwen-Screen 2026-11-25)", () => {
  it("Standard-Logger ohne Injektion: kein Stack-Overflow, Ausgabe über console.log und console.error", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { log: _l, err: _e, ...ohneLogger } = deps();
      expect(await runEval(argv(), ohneLogger)).toBe(0);
      expect(JSON.parse(String(logSpy.mock.calls.at(-1)![0])).started).toBe(true);
      fake.key = { status: 401, body: { error: { message: "API key expired", code: 401 } } };
      expect(await runEval(argv(), ohneLogger)).toBe(3);
      expect(String(errSpy.mock.calls.at(-1)![0])).toContain("nicht gestartet: Provider lehnt den Schlüssel ab (HTTP 401)");
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("Startprüfung: abgelaufener Schlüssel (GET /key → 401) startet keine Aufgabe und stellt keinen Modellrequest", async () => {
    fake.key = { status: 401, body: { error: { message: "API key expired", code: 401 } } };
    expect(await runEval(argv(), deps())).toBe(3);
    expect(errs.join("\n")).toContain("nicht gestartet: Provider lehnt den Schlüssel ab (HTTP 401)");
    expect(allTasks()).toEqual([]);
    expect(fake.completionCount).toBe(0);
    // Der Schlüssel wird an den Provider geschickt, aber nie ausgegeben
    expect(fake.requests.find((r) => r.path.endsWith("/key"))!.headers.authorization).toBe("Bearer sk-test-not-real");
    expect(errs.join("\n")).not.toContain("sk-test-not-real");
  });

  it("Startprüfung: Restlimit des Schlüssels unter dem Experimentbudget → kein Start, ohne Zahlen aus der Antwort", async () => {
    // Budget max_total 9 EUR bei 0,9 EUR/USD = 10 USD
    fake.key = { status: 200, body: { data: { limit: 20, limit_remaining: 9.99 } } };
    expect(await runEval(argv(), deps())).toBe(3);
    expect(errs.join("\n")).toContain("nicht gestartet: Restlimit des Schlüssels liegt unter dem Experimentbudget");
    expect(errs.join("\n")).not.toContain("9.99");
    expect(allTasks()).toEqual([]);
    fake.key = { status: 200, body: { data: { limit: 20, limit_remaining: 10.01 } } };
    expect(await runEval(argv(), deps())).toBe(0);
  });

  for (const status of [401, 402, 403]) {
    it(`HTTP ${status} vom Provider im ersten Trial: infra_error ohne Bewertung, globaler Stopp, Reservierung mit 0 abgeschlossen`, async () => {
      const calling = new ProxyCallingAdapter();
      fake.enqueue({ kind: "error", status, body: { error: { message: status === 402 ? "Insufficient credits" : "API key expired", code: status } } });
      expect(await runEval(argv(), deps({ adapters: { ...adapters, n8n: calling } }))).toBe(0);
      expect(calling.statuses).toEqual([status]);
      // Nach dem Stopp startet keine weitere Aufgabe und kein weiterer Request erreicht den Provider
      expect(allTasks()).toEqual([]);
      expect(fake.completionCount).toBe(1);

      const summary = JSON.parse(out.at(-1)!);
      expect(summary.stop_reason).toContain(`Provider lehnt Zugang ab (HTTP ${status}`);
      const results = JSON.parse(await readFile(join(summary.out_dir, "results.json"), "utf8"));
      const [first, ...rest] = results.trials as Array<{ task_id: string; status: string; reason: string | null; grade: unknown }>;
      expect(first).toMatchObject({ task_id: "A1", status: "infra_error", grade: null });
      expect(first!.reason).toContain(`HTTP ${status}`);
      expect(rest.map((t) => t.status)).toEqual(Array(6).fill("not_run"));
      for (const t of rest) expect(t.reason).toContain("Provider lehnt Zugang ab");
      expect(results.coverage).toMatchObject({ started: 1, completed: 0, passed: 0 });

      const ledger = new Ledger(join(summary.out_dir, "ledger.sqlite"));
      try {
        const reqs = ledger.listRequests(summary.experiment_id ?? results.experiment_id);
        expect(reqs).toHaveLength(1);
        expect(reqs[0]).toMatchObject({ status: "settled", cost_nano: 0, cost_source: "rejected", output_tokens: 0 });
        expect(reqs[0]!.error).toContain(`HTTP ${status}`);
        expect(ledger.listPending(results.experiment_id)).toEqual([]);
        expect(ledger.getExperiment(results.experiment_id)!.halted_kind).toBe("provider");
      } finally {
        ledger.close();
      }
      const pub = JSON.parse(await readFile(join(summary.out_dir, "publication.json"), "utf8"));
      expect(pub.render_error).toBeNull();
    });
  }

  it("HTTP 404 ohne Endpunkt auf der Route (Pilot 1, 2026-12-01): infra_error, globaler Stopp, keine Bewertung", async () => {
    const calling = new ProxyCallingAdapter();
    fake.enqueue({ kind: "error", status: 404, body: { error: { code: 404, message: "No endpoints found for x. Filter by Guardrails removed deepseek (Paid model training violation (account settings))" } } });
    expect(await runEval(argv(), deps({ adapters: { ...adapters, n8n: calling } }))).toBe(0);
    expect(allTasks()).toEqual([]);
    expect(fake.completionCount).toBe(1);
    const summary = JSON.parse(out.at(-1)!);
    expect(summary.stop_reason).toContain("Kein Endpunkt auf der Route (HTTP 404");
    const results = JSON.parse(await readFile(join(summary.out_dir, "results.json"), "utf8"));
    expect(results.trials[0]).toMatchObject({ task_id: "A1", status: "infra_error", grade: null });
    expect(results.trials.slice(1).map((t: { status: string }) => t.status)).toEqual(Array(6).fill("not_run"));
  });

  it("Provider-Fehler ohne Zugangsbezug (HTTP 500) stoppt das Experiment nicht", async () => {
    const calling = new ProxyCallingAdapter();
    fake.enqueue({ kind: "error", status: 500, body: { error: { message: "boom" } } });
    expect(await runEval(argv(), deps({ adapters: { ...adapters, n8n: calling } }))).toBe(0);
    expect(allTasks()).toEqual(["A2", "A3", "A4", "A5", "A6", "A7"]);
  });
});

describe("Feste Kandidatenroute über eval (Etappe D, R1)", () => {
  async function withOrder(order: string): Promise<void> {
    const path = join(profilesDir, "test-kandidat.yaml");
    const text = await readFile(path, "utf8");
    await writeFile(path, text.replace(/^(\s*)thinking: standard(.*)$/m, `$1thinking: standard$2\n$1provider_order: [${order}]`));
  }

  it("Preis aus dem genannten Endpunkt, provider.order ohne Fallback, Route in Manifest und Bericht", async () => {
    await withOrder("anbieter-b");
    fake.endpoints.set(MODEL, [
      { tag: "anbieter-a", provider_name: "A", pricing: { prompt: "0.00000001", completion: "0.00000004" } },
      { tag: "anbieter-b", provider_name: "B", pricing: { prompt: "0.0000002", completion: "0.0000008" } },
    ]);
    const calling = new ProxyCallingAdapter();
    fake.enqueue({ kind: "json", id: "g-route", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, provider: "B" });
    fake.generations.set("g-route", { id: "g-route" });
    expect(await runEval(argv("--task", "A1"), deps({ adapters: { ...adapters, n8n: calling } }))).toBe(0);
    const sent = fake.requests.find((r) => r.path.endsWith("/chat/completions"))!;
    expect(sent.body.provider).toEqual({ order: ["anbieter-b"], allow_fallbacks: false });
    const outDir = JSON.parse(out.at(-1)!).out_dir as string;
    const report = JSON.parse(await readFile(join(outDir, "report.json"), "utf8"));
    expect(report.manifest.route).toEqual({ provider_order: ["anbieter-b"] });
    expect(report.manifest.price).toMatchObject({ input: 0.0000002, output: 0.0000008 });
    expect(report.manifest.price.source).toContain("/endpoints (anbieter-b)");
    expect(await readFile(join(outDir, "report.md"), "utf8")).toContain("Route anbieter-b (fest, ohne Fallback)");
    const pub = JSON.parse(await readFile(join(outDir, "publication.json"), "utf8"));
    expect(pub.warnings.join(" ")).not.toContain("Kandidatenroute nicht festgelegt");
  });

  it("unbekannter Anbieter in provider_order: kein Start, kein Request", async () => {
    await withOrder("gibt-es-nicht");
    fake.endpoints.set(MODEL, [{ tag: "anbieter-a", pricing: { prompt: "0.0000001", completion: "0.0000004" } }]);
    expect(await runEval(argv("--task", "A1"), deps())).toBe(3);
    expect(errs.join("\n")).toMatch(/nicht gestartet: .*Anbieter „gibt-es-nicht“ nicht unter den Endpunkten/);
    expect(fake.completionCount).toBe(0);
  });

  it("ohne provider_order: Warnung im Bericht", async () => {
    const calling = new ProxyCallingAdapter();
    fake.enqueue({ kind: "json", id: "g-frei", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    fake.generations.set("g-frei", { id: "g-frei" });
    expect(await runEval(argv("--task", "A1"), deps({ adapters: { ...adapters, n8n: calling } }))).toBe(0);
    const outDir = JSON.parse(out.at(-1)!).out_dir as string;
    const pub = JSON.parse(await readFile(join(outDir, "publication.json"), "utf8"));
    expect(pub.warnings).toContain("Kandidatenroute nicht festgelegt: OpenRouter wählt den Anbieter, Preis aus /models");
  });
});

describe("Reasoning-Deckel je Route über eval (Befund C.6)", () => {
  it("Route ohne Token-Budget laut /models: Kandidat bekommt eine Stufe, das Manifest hält es fest", async () => {
    fake.models = [{ id: MODEL, context_length: 200_000, pricing: { prompt: "0.0000001", completion: "0.0000004" }, reasoning: { supported_efforts: ["high", "medium", "low"], default_effort: "high" } }];
    const calling = new ProxyCallingAdapter();
    fake.enqueue({ kind: "json", id: "g-eff", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    fake.generations.set("g-eff", { id: "g-eff" }); // Stichprobenabgleich sofort beantwortet, kein Warten
    expect(await runEval(argv("--task", "A1"), deps({ adapters: { ...adapters, n8n: calling } }))).toBe(0);
    const sent = fake.requests.find((r) => r.path.endsWith("/chat/completions"))!;
    expect(sent.body.reasoning).toEqual({ effort: "medium" });
    const outDir = JSON.parse(out.at(-1)!).out_dir as string;
    const report = JSON.parse(await readFile(join(outDir, "report.json"), "utf8"));
    expect(report.manifest.reasoning_cap).toEqual({ control: "effort" });
  });

  it("Route mit Token-Budget: Deckel wie bisher", async () => {
    fake.models = [{ id: MODEL, context_length: 200_000, pricing: { prompt: "0.0000001", completion: "0.0000004" }, reasoning: { supports_max_tokens: true } }];
    const calling = new ProxyCallingAdapter();
    fake.enqueue({ kind: "json", id: "g-bud", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    fake.generations.set("g-bud", { id: "g-bud" });
    expect(await runEval(argv("--task", "A1"), deps({ adapters: { ...adapters, n8n: calling } }))).toBe(0);
    const sent = fake.requests.find((r) => r.path.endsWith("/chat/completions"))!;
    expect(sent.body.reasoning).toEqual({ max_tokens: 50 });
  });
});
