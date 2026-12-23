// Teststeuerung (B.1): Screen mit simulierten Adaptern gegen den simulierten Provider.
// Abnahmetest 3 (Start abgelehnt), 13 (Status unterscheidbar), Konzept 9 (Abdeckung, nicht gestartet).
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FxRate, RoutePrice } from "../contracts/index.ts";
import { type AdapterOutcome, type Grader, runScreen, type ScreenOptions, type TaskAdapter, type TrialContext } from "../src/controller/screen.ts";
import { parseProfile } from "../src/profile/load.ts";
import { loadSuite } from "../src/suite/load.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";
import { MSG, TEST_PRICE } from "./fakes/harness.ts";

const SUITE_DIR = new URL("./fixtures/suite-mini/", import.meta.url).pathname;
const FX = FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-10-21T08:00:00Z" });
const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });

let dir: string;
let fake: FakeOpenRouter;
let fakeUrl: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-screen-"));
  fake = new FakeOpenRouter();
  fakeUrl = await fake.start();
});
afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});

/** Adapter, der wie ein Agent über den Proxy fragt und ein Artefakt schreibt. */
class ChatAdapter implements TaskAdapter {
  readonly contexts: TrialContext[] = [];
  constructor(private readonly calls = 1) {}
  async run(ctx: TrialContext): Promise<AdapterOutcome> {
    this.contexts.push(ctx);
    for (let i = 0; i < this.calls; i++) {
      const r = await fetch(`${ctx.proxyBaseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` },
        body: JSON.stringify({ ...MSG, max_tokens: ctx.maxOutputTokensPerRequest }),
      });
      if (r.status === 403) return { kind: "limit_stopped", reason: (await r.json()).error.code };
      if (!r.ok) return { kind: "infra_error", reason: `HTTP ${r.status}` };
    }
    await writeFile(join(ctx.workDir, "ergebnis.txt"), "12\n");
    return { kind: "completed" };
  }
}

const fileGrader: Grader = {
  async grade({ workDir }) {
    const text = await readFile(join(workDir, "ergebnis.txt"), "utf8").catch(() => "");
    return { pass: text.trim() === "12", detail: "ergebnis.txt" };
  },
};

async function options(over: Partial<ScreenOptions> = {}): Promise<ScreenOptions> {
  const profile = parseProfile(await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8"));
  return {
    profile,
    suite: await loadSuite({ dir: SUITE_DIR, devMode: true }),
    suiteDir: SUITE_DIR,
    price: TEST_PRICE,
    fx: FX,
    apiKey: "sk-test-not-real",
    upstreamBaseUrl: fakeUrl,
    adapters: { pi: new ChatAdapter(), pi_container: new ChatAdapter() },
    graders: { A2: fileGrader, A6: fileGrader },
    planned: { judge_eur: 0, setup_eur: 0 },
    outRoot: dir,
    runner: { version: "0.0.0", commit: "b".repeat(40) },
    reconcileSleep: async () => {},
    ...over,
  };
}

describe("Teststeuerung: Screen", () => {
  it("führt alle Aufgaben seriell aus, bewertet am Endzustand und schreibt Bericht und Ergebnis", async () => {
    fake.enqueue({ kind: "json", id: "g-a2", usage: usage(20, 5) }, { kind: "json", id: "g-a6", usage: usage(20, 5) });
    const pi = new ChatAdapter();
    const res = await runScreen(await options({ adapters: { pi, pi_container: new ChatAdapter() } }));

    expect(res.started).toBe(true);
    expect(res.trials.map((t) => [t.task_id, t.status])).toEqual([["A2", "passed"], ["A6", "passed"]]);
    expect(res.coverage).toEqual({ planned: 2, started: 2, completed: 2, passed: 2 });
    // Stichprobenabgleich gegen /generation läuft nach dem Lauf mit (SPEC 10); der Fake kennt keine Generationen
    expect(res.generation_check).toMatchObject({ checked: 2, unavailable: 2 });
    // Höchstwert je Request: Standardanteil 25 % des Trialrahmens (A2: 16 000 → 4000)
    expect(pi.contexts[0]!.maxOutputTokensPerRequest).toBe(4000);
    expect(fake.requests.filter((r) => r.path.endsWith("/chat/completions")).map((r) => r.body.max_tokens)).toEqual([4000, 7500]);

    const results = JSON.parse(await readFile(join(res.out_dir, "results.json"), "utf8"));
    expect(results.trials).toHaveLength(2);
    const report = JSON.parse(await readFile(join(res.out_dir, "report.json"), "utf8"));
    expect(report.status_counts.passed).toBe(2);
    expect(report.manifest.suite.provenance.mode).toBe("dev_unreleased");
  });

  it("übernimmt einen Höchstwert je Request aus dem Suite-Manifest", async () => {
    fake.enqueue({ kind: "json", id: "g-1", usage: usage(20, 5) });
    const opts = await options({ taskIds: ["A2"] });
    opts.suite.manifest.tasks[0]!.limits.max_output_tokens_per_request = 1234;
    const pi = new ChatAdapter();
    await runScreen({ ...opts, adapters: { pi } });
    expect(pi.contexts[0]!.maxOutputTokensPerRequest).toBe(1234);
  });

  it("begrenzt Reasoning mit dem Standardanteil oder dem Wert aus dem Manifest und vermerkt aufgebrauchte Requests", async () => {
    // Antwort schöpft max_tokens aus und besteht fast nur aus Reasoning (Befund A1, 2026-11-08)
    fake.enqueue({ kind: "json", id: "g-1", usage: { ...usage(20, 1000), completion_tokens_details: { reasoning_tokens: 999 } } });
    const opts = await options({ taskIds: ["A2"] });
    opts.suite.manifest.tasks[0]!.limits.max_output_tokens_per_request = 1000;
    const res = await runScreen({ ...opts, adapters: { pi: new ChatAdapter() } });
    expect(fake.requests[0]!.body.reasoning).toEqual({ max_tokens: 500 });
    const report = JSON.parse(await readFile(join(res.out_dir, "report.json"), "utf8"));
    expect(report.trials[0].reasoning_exhausted).toBe(1);

    fake.enqueue({ kind: "json", id: "g-2", usage: usage(20, 5) });
    const opts2 = await options({ taskIds: ["A2"] });
    opts2.suite.manifest.tasks[0]!.limits.max_output_tokens_per_request = 1000;
    opts2.suite.manifest.tasks[0]!.limits.max_reasoning_share = 0.3;
    await runScreen({ ...opts2, adapters: { pi: new ChatAdapter() } });
    const chats = fake.requests.filter((r) => r.path.endsWith("/chat/completions"));
    expect(chats.at(-1)!.body.reasoning).toEqual({ max_tokens: 300 });
  });

  it("startet bei zu teurer Route nicht und sendet keinen Request (Abnahmetest 3)", async () => {
    const expensive = RoutePrice.parse({ ...TEST_PRICE, input: 300, output: 1500 });
    const res = await runScreen(await options({ price: expensive }));
    expect(res.started).toBe(false);
    expect(res.stop_reason).toMatch(/Kandidaten-Hülle/);
    expect(res.trials.every((t) => t.status === "not_run" && t.trial_id === null)).toBe(true);
    expect(fake.requests).toHaveLength(0);
  });

  it("startet ohne passenden Adapter nicht (Konzept 12.3)", async () => {
    const res = await runScreen(await options({ adapters: { pi: new ChatAdapter() } }));
    expect(res.started).toBe(false);
    expect(res.stop_reason).toMatch(/A6: kein Adapter für Ausführungsweg pi_container/);
    expect(fake.requests).toHaveLength(0);
  });

  it("lehnt Preset verify ohne Fortsetzung ab und unbekannte Aufgaben", async () => {
    const opts = await options({ taskIds: ["A9"] });
    opts.profile.profile.experiment.preset = "verify";
    const res = await runScreen(opts);
    expect(res.stop_reason).toMatch(/braucht eine Fortsetzung mit --preset verify --experiment/);
    expect(res.stop_reason).toMatch(/unbekannte Aufgaben: A9/);
  });

  it("trennt Infrastrukturfehler, Limitstopp, offene Bewertung und Fehlschlag (Abnahmetest 13)", async () => {
    fake.enqueue({ kind: "json", id: "g-1", usage: usage(20, 5) });
    const boom: TaskAdapter = { run: async () => { throw new Error("Container startet nicht"); } };
    let res = await runScreen(await options({ adapters: { pi: boom, pi_container: new ChatAdapter() }, graders: {} }));
    expect(res.trials.map((t) => t.status)).toEqual(["infra_error", "pending_review"]);
    expect(res.trials[0]!.reason).toMatch(/Container startet nicht/);

    // A6 mit 20 erlaubten Requests; der Adapter will 21 → Proxy stoppt mit 403
    fake.enqueue(...Array.from({ length: 21 }, (_, i) => ({ kind: "json" as const, id: `g-x${i}`, usage: usage(5, 1) })));
    const wrong: Grader = { grade: async () => ({ pass: false, detail: "falsche Summe" }) };
    res = await runScreen(await options({ adapters: { pi: new ChatAdapter(), pi_container: new ChatAdapter(21) }, graders: { A2: wrong } }));
    expect(res.trials.map((t) => [t.status, t.reason])).toEqual([["failed", "falsche Summe"], ["limit_stopped", "request_limit"]]);
  });

  it("startet nach einem Experimentstopp keine weiteren Trials (Konzept 9)", async () => {
    // Native Inputusage weit über der Schätzung → Proxy stoppt das Experiment (Abnahmetest 27)
    fake.enqueue({ kind: "json", id: "g-under", usage: usage(50_000, 5) });
    const res = await runScreen(await options());
    expect(res.trials.map((t) => t.status)).toEqual(["limit_stopped", "not_run"]);
    expect(res.trials[1]!.reason).toMatch(/Experiment gestoppt/);
    expect(res.coverage).toEqual({ planned: 2, started: 1, completed: 0, passed: 0 });
  });

  it("startet nach der aktiven Screen-Deadline keine weiteren Trials", async () => {
    fake.enqueue({ kind: "json", id: "g-1", usage: usage(20, 5) });
    let t = Date.parse("2026-10-21T10:00:00Z");
    // Erster Trial verbraucht 91 Minuten; Screen-Deadline im Beispielprofil: 90 Minuten
    const slow: TaskAdapter = { run: async (ctx) => { t += 91 * 60_000; return new ChatAdapter().run(ctx); } };
    const res = await runScreen(await options({ now: () => t, adapters: { pi: slow, pi_container: new ChatAdapter() } }));
    expect(res.trials[1]).toMatchObject({ status: "not_run", reason: "aktive Screen-Deadline erreicht" });
  });
});
