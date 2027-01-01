// v0.3.0: Verify-Fortsetzung (Konzept 3.2, 7.1, 7.4 „Vor der Verify-Fortsetzung“, Abnahmetest 31 und 38).
// Simulierter Provider, simulierte Adapter; kein echter Modellaufruf.
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FxRate, RoutePrice } from "../contracts/index.ts";
import { Ledger } from "../src/accounting/ledger.ts";
import { type AdapterOutcome, type Grader, runScreen, type ScreenOptions, type TaskAdapter, type TrialContext } from "../src/controller/screen.ts";
import { findExperimentRuns, forecastContinuation, profileSha256, screenBlockers, verifyTrialId } from "../src/controller/verify.ts";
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
let seq = 0;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-verify-"));
  fake = new FakeOpenRouter();
  fakeUrl = await fake.start();
});
afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});

class ChatAdapter implements TaskAdapter {
  readonly trialIds: string[] = [];
  async run(ctx: TrialContext): Promise<AdapterOutcome> {
    this.trialIds.push(ctx.trialId);
    const r = await fetch(`${ctx.proxyBaseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` },
      body: JSON.stringify({ ...MSG, max_tokens: ctx.maxOutputTokensPerRequest }),
    });
    if (r.status === 403) return { kind: "limit_stopped", reason: (await r.json()).error.code };
    if (!r.ok) return { kind: "infra_error", reason: `HTTP ${r.status}` };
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

function answers(n: number): void {
  for (let i = 0; i < n; i++) fake.enqueue({ kind: "json", id: `g-${++seq}`, usage: usage(20, 5) });
}

async function options(over: Partial<ScreenOptions> = {}): Promise<ScreenOptions & { adapter: ChatAdapter }> {
  const profile = parseProfile(await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8"));
  const adapter = new ChatAdapter();
  return {
    adapter,
    profile,
    suite: await loadSuite({ dir: SUITE_DIR, devMode: true }),
    suiteDir: SUITE_DIR,
    price: TEST_PRICE,
    fx: FX,
    apiKey: "sk-test-not-real",
    upstreamBaseUrl: fakeUrl,
    adapters: { pi: adapter, pi_container: adapter },
    graders: { A2: fileGrader, A6: fileGrader },
    planned: { judge_eur: 0, setup_eur: 0 },
    outRoot: dir,
    runner: { version: "0.4.0", commit: "c".repeat(40) },
    reconcileSleep: async () => {},
    generationCheck: false,
    ...over,
  };
}

async function screen() {
  answers(2);
  const res = await runScreen(await options());
  expect(res.started).toBe(true);
  return res;
}

async function verifyOpts(experimentId: string, over: Partial<ScreenOptions> = {}) {
  const found = await findExperimentRuns(dir, experimentId);
  return options({ verify: { screen: found.screens[0]!, priorVerifies: found.verifies }, ...over });
}

const exists = (p: string) => access(p).then(() => true, () => false);

describe("Verify-Fortsetzung", () => {
  it("ergänzt Runde 2 und 3 im Kostenbuch des Screens, ohne die Screen-Trials erneut auszuführen", async () => {
    const s = await screen();
    answers(4);
    const opts = await verifyOpts(s.experiment_id);
    const v = await runScreen(opts);

    expect(v.started).toBe(true);
    expect(v.stop_reason).toBeNull();
    expect(v.run_id).toMatch(/^verify-/);
    expect(v.experiment_id).toBe(s.experiment_id);
    // Nur die vier neuen Trials liefen, in der Aufgabenreihenfolge, Runde 2 vor Runde 3
    expect(opts.adapter.trialIds).toEqual(["r2-A2", "r2-A6", "r3-A2", "r3-A6"].map((x) => `${s.experiment_id}-${x}`));
    expect(v.verify!.executed_trial_ids).toEqual(opts.adapter.trialIds);
    // Ergebnis enthält alle sechs Trials des Experiments, Screen zuerst
    expect(v.trials.map((t) => t.trial_id)).toEqual([...s.trials.map((t) => t.trial_id), ...opts.adapter.trialIds]);
    expect(v.coverage).toEqual({ planned: 6, started: 6, completed: 6, passed: 6 });

    // Gemeinsames Kostenbuch im Screen-Ordner, Sicherung davor, kein zweites Kostenbuch
    expect(await exists(join(v.out_dir, "ledger.sqlite"))).toBe(false);
    const screenFiles = await readdir(s.out_dir);
    expect(screenFiles.some((f) => /^ledger\.sqlite\.bak\.\d{8}-\d{6}$/.test(f))).toBe(true);
    const ledger = new Ledger(join(s.out_dir, "ledger.sqlite"));
    const reqs = ledger.listRequests(s.experiment_id);
    // Abnahmetest 38: jede Request-ID genau einmal, 2 aus dem Screen + 4 aus dem Verify
    expect(reqs.filter((r) => r.role === "candidate")).toHaveLength(6);
    expect(new Set(reqs.map((r) => r.request_id)).size).toBe(reqs.length);
    expect(new Set(reqs.map((r) => r.run_id))).toEqual(new Set([s.run_id, v.run_id]));
    ledger.close();

    const report = JSON.parse(await readFile(join(v.out_dir, "report.json"), "utf8"));
    expect(report.manifest.preset).toBe("verify");
    expect(report.manifest.verify).toMatchObject({ screen_run_id: s.run_id, rounds: [2, 3], ledger_path: `../${s.run_id}/ledger.sqlite`, prior_verify_runs: [] });
    expect(report.manifest.verify.forecast).toMatchObject({ ok: true, trials_left: 4, open_requests: 0 });
    expect(report.manifest.profile_sha256).toBe(profileSha256(opts.profile.profile));
    expect(report.status_counts.passed).toBe(6);
    // Kosten des Experiments genau einmal: Summe aller sechs Requests
    const sum = reqs.reduce((a, r) => a + (r.cost_nano ?? 0), 0) / 1e9;
    expect(report.budget.total.settled_usd).toBeCloseTo(sum, 12);

    // Screen-Bericht bleibt unverändert
    const screenReport = JSON.parse(await readFile(join(s.out_dir, "report.json"), "utf8"));
    expect(screenReport.status_counts.passed).toBe(2);

    // Verify-Bericht: Übersicht je Aufgabe, Aussageebene, Hinweise
    const md = await readFile(join(v.out_dir, "report.md"), "utf8");
    expect(md).toMatch(/^# T01 Praxis-Eval – Verify-Bericht verify-/);
    expect(md).toMatch(/## Verify je Aufgabe/);
    expect(md).toMatch(/\| A2 · .* \| 3 von 3 \| 1: bestanden, 2: bestanden, 3: bestanden \|/);
    expect(md).toMatch(/Runde 1 ist der Screen screen-/);
    const csv = await readFile(join(v.out_dir, "verify-summary.csv"), "utf8");
    expect(csv.split("\n")[0]).toMatch(/^area,task_id,title,attempts,started,passed/);
    expect(csv).toMatch(/,A2,.*,3,3,3,0,0,0,0,/);
    const pub = JSON.parse(await readFile(join(v.out_dir, "publication.json"), "utf8"));
    expect(pub.claim_level).toBe("verify_single_profile");
    expect(pub.allowed.profile_comparison).toBe(false);
    expect(pub.warnings[0]).toMatch(/^Verify: drei Versuche je Aufgabe/);
    expect(pub.render_checks.html_offline.ok).toBe(true);

    // Neuauswertung aus Rohdaten findet das gemeinsame Kostenbuch
    const { runReport } = await import("../src/cli/report-run.ts");
    expect(await runReport(["--run", v.out_dir], { log: () => {}, err: () => {}, renderer: { version: "0.4.0", commit: "c".repeat(40) } })).toBe(0);
    expect(JSON.parse(await readFile(join(v.out_dir, "report.json"), "utf8")).budget.total.settled_usd).toBeCloseTo(sum, 12);
  });

  it("Screen-Bericht nach Verify enthält nur den Screen (v0.3.2)", async () => {
    const { runReport } = await import("../src/cli/report-run.ts");
    const quiet = { log: () => {}, err: () => {}, renderer: { version: "0.4.0", commit: "c".repeat(40) } };
    const read = (d: string, f: string) => readFile(join(d, f), "utf8");
    const files = ["report.json", "report.md", "report.html", "summary.csv", "requests.csv", "rejections.csv"];
    const s = await screen();
    const before = Object.fromEntries(await Promise.all(files.map(async (f) => [f, await read(s.out_dir, f)])));
    answers(4);
    const v = await runScreen(await verifyOpts(s.experiment_id));
    const verifyBefore = await read(v.out_dir, "report.json");
    // Stopp während des Verify: gehört nicht in den Screen-Bericht
    const db = new (await import("node:sqlite")).DatabaseSync(join(s.out_dir, "ledger.sqlite"));
    db.prepare("UPDATE experiments SET halted_reason = 'Stopp im Verify'").run();
    db.close();

    expect(await runReport(["--run", s.out_dir], quiet)).toBe(0);
    const after = JSON.parse(await read(s.out_dir, "report.json"));
    expect(after.budget.excluded_runs).toEqual([v.run_id]);
    delete after.budget.excluded_runs;
    expect(after).toEqual(JSON.parse(before["report.json"]!));
    for (const f of ["summary.csv", "requests.csv", "rejections.csv"]) expect(await read(s.out_dir, f), f).toBe(before[f]);
    const sentence = `Beträge und Trials nur dieses Laufs. Das Kostenbuch enthält auch ${v.run_id}; Budget und Kosten des ganzen Experiments stehen im Verify-Bericht.`;
    expect((await read(s.out_dir, "report.md")).replace(`${sentence}\n\n`, "")).toBe(before["report.md"]);
    expect((await read(s.out_dir, "report.html")).replace(`<p>${sentence}</p>\n`, "")).toBe(before["report.html"]);

    // Verify-Bericht bleibt über das ganze Experiment und zeigt dessen Stopp
    expect(await runReport(["--run", v.out_dir], quiet)).toBe(0);
    const verifyAfter = JSON.parse(await read(v.out_dir, "report.json"));
    expect(verifyAfter.budget.stop_reason).toBe("Stopp im Verify");
    verifyAfter.budget.stop_reason = null;
    expect(verifyAfter).toEqual(JSON.parse(verifyBefore));
    expect(verifyAfter.trials).toHaveLength(6);
  });

  it("startet keine vierte Runde und dupliziert keine Trials (Abnahmetest 31)", async () => {
    const s = await screen();
    answers(4);
    await runScreen(await verifyOpts(s.experiment_id));
    const before = fake.requests.length;
    const again = await runScreen(await verifyOpts(s.experiment_id));
    expect(again.started).toBe(false);
    expect(again.stop_reason).toMatch(/keine vierte Runde/);
    expect(fake.requests.length).toBe(before);
  });

  it("setzt nach einem Abbruch nur fehlende Trials fort; ein gestarteter Trial ohne Ergebnis zählt und wird nicht ersetzt", async () => {
    const s = await screen();
    // Abgebrochener früherer Verify-Lauf: Trial r2-A2 im Kostenbuch, aber kein results.json
    const ledger = new Ledger(join(s.out_dir, "ledger.sqlite"));
    ledger.registerTrial({ trial_id: verifyTrialId(s.experiment_id, 2, "A2"), experiment_id: s.experiment_id, run_id: "verify-abgebrochen", task_id: "A2", role: "candidate", model: "author/model-version", max_requests: 1, max_input_tokens: 1, max_output_tokens: 1, deadline_ms: Date.now() });
    ledger.close();
    answers(3);
    const opts = await verifyOpts(s.experiment_id);
    const v = await runScreen(opts);
    expect(v.started).toBe(true);
    expect(opts.adapter.trialIds).toEqual(["r2-A6", "r3-A2", "r3-A6"].map((x) => `${s.experiment_id}-${x}`));
    const orphan = v.trials.find((t) => t.trial_id === verifyTrialId(s.experiment_id, 2, "A2"))!;
    expect(orphan.status).toBe("infra_error");
    expect(orphan.reason).toMatch(/zählt und wird nicht ersetzt/);
  });

  it("startet nicht bei offener Abrechnung im Screen", async () => {
    const s = await screen();
    const ledger = new Ledger(join(s.out_dir, "ledger.sqlite"));
    const r = ledger.reserve({ trial_id: s.trials[0]!.trial_id!, stage_id: null, est_input_tokens: 1, max_output_tokens: 1, reserved_nano: 10, now_ms: Date.now() });
    expect(r.ok).toBe(true);
    ledger.close();
    const before = fake.requests.length;
    const v = await runScreen(await verifyOpts(s.experiment_id));
    expect(v.started).toBe(false);
    expect(v.stop_reason).toMatch(/offene Abrechnung im Experiment \(1 Requests\); zuerst npm run settle-open/);
    expect(fake.requests.length).toBe(before);
  });

  it("startet nicht bei geänderten Bedingungen; ein anderer Tarif ist nur ein Hinweis", async () => {
    const s = await screen();
    const changed = await verifyOpts(s.experiment_id);
    changed.profile = { ...changed.profile, tokenizerFactor: 1.7 };
    const a = await runScreen(changed);
    expect(a.started).toBe(false);
    expect(a.stop_reason).toMatch(/Inputschätzung geändert/);

    const route = await verifyOpts(s.experiment_id);
    route.profile.profile.model.provider_order = ["anderer"];
    expect((await runScreen(route)).stop_reason).toMatch(/Route geändert/);

    const budget = await verifyOpts(s.experiment_id);
    budget.profile.profile.budget.candidate_max = 7;
    expect((await runScreen(budget)).stop_reason).toMatch(/Budgets im Profil weichen vom Kostenbuch/);

    const fx = await verifyOpts(s.experiment_id, { fx: FxRate.parse({ ...FX, eur_per_usd: 0.95 }) });
    expect((await runScreen(fx)).stop_reason).toMatch(/weicht vom gespeicherten Kurs/);

    const tasks = await verifyOpts(s.experiment_id, { taskIds: ["A2"] });
    expect((await runScreen(tasks)).stop_reason).toMatch(/--task ist nicht zulässig/);

    answers(4);
    const price = await verifyOpts(s.experiment_id, { price: RoutePrice.parse({ ...TEST_PRICE, output: 16 }) });
    const v = await runScreen(price);
    expect(v.started).toBe(true);
    const report = JSON.parse(await readFile(join(v.out_dir, "report.json"), "utf8"));
    expect(report.manifest.verify.condition_warnings.join()).toMatch(/Tarif der Route geändert/);
  });

  it("verlangt einen Screen mit nachweislich gleichem Trialpfad", async () => {
    const s = await screen();
    const found = await findExperimentRuns(dir, s.experiment_id);
    const old = { ...found.screens[0]!, manifest: { ...found.screens[0]!.manifest!, runner_version: "0.1.4" } };
    const v = await runScreen(await options({ verify: { screen: old, priorVerifies: [] } }));
    expect(v.stop_reason).toMatch(/Screen lief mit Runner 0\.1\.4; Trialpfad nicht als unverändert nachgewiesen/);
  });

  it("setzt Screens bis v0.3.5 nicht fort: v0.4.0 ändert die Testbedingungen (Limits genannt, Bewertung am Limit)", async () => {
    const s = await screen();
    const found = await findExperimentRuns(dir, s.experiment_id);
    // Manifest eines Screens von v0.3.5: älterer Stand, ohne Limitregel und Ausführungsschritt
    const { trial_limits: _l, execution_tasks: _e, ...manifest } = found.screens[0]!.manifest!;
    const old = { ...found.screens[0]!, manifest: { ...manifest, runner_version: "0.3.5" } };
    const v = await runScreen(await options({ verify: { screen: old, priorVerifies: [] } }));
    expect(v.started).toBe(false);
    expect(v.stop_reason).toMatch(/Screen lief mit Runner 0\.3\.5; Trialpfad nicht als unverändert nachgewiesen \(zulässig: 0\.4\.0\)/);
    expect(v.stop_reason).toMatch(/Limitregel geändert \(Screen null, jetzt \{"disclosed":true,"graded_at_limit":true\}\)/);
  });

  it("lehnt einen Teilscreen und einen gestoppten Screen ab", async () => {
    answers(1);
    const part = await runScreen(await options({ taskIds: ["A2"] }));
    const found = await findExperimentRuns(dir, part.experiment_id);
    expect(screenBlockers(found.screens[0]!, ["A2", "A6"]).join()).toMatch(/unvollständig \(fehlend: A6\); ein Teilscreen reicht nicht/);
    const stopped = { ...found.screens[0]!, results: { ...found.screens[0]!.results, stop_reason: "Experiment gestoppt: x" } };
    expect(screenBlockers(stopped, ["A2"]).join()).toMatch(/endete mit Stoppgrund/);
  });
});

describe("Verify-Übersicht je Aufgabe", () => {
  it("bildet Median und Spanne über alle Versuche und Kosten je Erfolg", async () => {
    const { buildVerifySummary, spread } = await import("../src/reporting/verify-summary.ts");
    expect(spread([3, null, 1, 2])).toEqual({ median: 2, min: 1, max: 3, n: 3 });
    expect(spread([1, 4])).toEqual({ median: 2.5, min: 1, max: 4, n: 2 });
    const row = (attempt: number, status: string, cost: number | null, tokens: [number, number] | null, sources = ["measured"]) => ({
      task_id: "A2", title: "T", area: "knowledge_work", attempt, trial_id: `t${attempt}`, status, status_label: status, elapsed_seconds: 60 * attempt,
      cost_eur: cost, open_requests: 0, input_tokens: tokens?.[0] ?? null, output_tokens: tokens?.[1] ?? null, cost_sources: sources,
    });
    const [r] = buildVerifySummary({ rows: [row(1, "passed", 0.1, [100, 10]), row(2, "limit_stopped", 0.3, [300, 30]), row(3, "failed", 0.2, null, ["key_residual"])], areas: [] } as never);
    expect(r).toMatchObject({ attempts: 3, passed: 1, aborted: 1, failed: 1, key_residual: true, tokens_per_success: null });
    expect(r!.cost_eur).toEqual({ median: 0.2, min: 0.1, max: 0.3, n: 3 });
    expect(r!.cost_per_success_eur).toBeCloseTo(0.6, 9);
    expect(r!.elapsed_seconds).toEqual({ median: 120, min: 60, max: 180, n: 3 });
    const { verifyRow } = await import("../src/reporting/document.ts");
    expect(verifyRow(r!)[7]).toMatch(/ein Erfolg, kein Medianvergleich/);
    // v0.4.0: Punktespalte; ohne Endwert steht ein Strich
    expect(verifyRow(r!)[3]).toBe("–");
  });
});

describe("Verify-Übersicht mit offenen Kosten und Budgetabbruch (v0.3.1)", () => {
  it("zeigt keinen Median über einen Teil der Versuche und kennzeichnet Budgetabbrüche", async () => {
    const { buildVerifySummary, renderVerifySummaryCsv } = await import("../src/reporting/verify-summary.ts");
    const { verifyRow } = await import("../src/reporting/document.ts");
    const row = (attempt: number, status: string, reason: string | null, cost: number | null, open: number) => ({
      task_id: "A6", title: "T", area: "technical", attempt, trial_id: `t${attempt}`, status, status_label: status === "passed" ? "bestanden" : "abgebrochen", reason, elapsed_seconds: 100,
      cost_eur: cost, open_requests: open, input_tokens: open ? null : 1000, output_tokens: open ? null : 100, cost_sources: ["measured"],
    });
    const [r] = buildVerifySummary({ rows: [row(1, "passed", "20/20", 0.07, 0), row(2, "limit_stopped", "Bearbeitungszeit abgelaufen", 0.05, 1), row(3, "limit_stopped", "budget_role", 0.04, 0)], areas: [] } as never);
    expect(r).toMatchObject({ cost_eur: null, tokens: null, cost_settled_attempts: 2, tokens_known_attempts: 2, budget_stops: 1 });
    expect(r!.statuses).toEqual(["bestanden", "abgebrochen", "abgebrochen (Budget)"]);
    const cells = verifyRow(r!);
    expect(cells[2]).toBe("1: bestanden, 2: abgebrochen, 3: abgebrochen (Budget)");
    expect(cells[5]).toBe("vorläufig: 2 von 3 Versuchen abgerechnet");
    expect(cells[6]).toBe("unbekannt: 2 von 3 Versuchen bekannt");
    expect(cells[7]).toBe("unbekannt");
    const csv = renderVerifySummaryCsv([r!]).split("\n");
    expect(csv[0]).toMatch(/,cost_settled_attempts,tokens_known_attempts,budget_stops,human_checked,limit_reached,score_median,score_min,score_max,score_known_attempts$/);
    expect(csv[1]).toMatch(/,,,,,,,,,false,2,2,1,0,0,,,,0$/);
  });
});

describe("Startregel der Fortsetzung (Abnahmetest 31)", () => {
  const budget = { currency: "EUR", target_total: 6, max_total: 9, candidate_max: 6, judge_max: 2, setup_max: 0.25, reserve: 0.75, screen_plan_basis: "worst_case_envelope", verify_plan_basis: "measured_screen_plus_remaining_forecast", verify_remaining_safety_factor: 1.5 } as never;
  const row = (run: string, role: string, usd: number, status = "settled") => ({ run_id: run, role, status, cost_nano: Math.round(usd * 1e9), reserved_nano: 0 }) as never;
  const base = { screenRunId: "screen-1", screenTrials: 7, trialsLeft: 14, eurPerUsd: 1, budget, activeMinutesUsed: 34, screenActiveMinutes: 34, totalMinutes: 240 };

  it("rechnet C_remaining = 2 × C_screen × 1,5 und zählt bezahlte Beträge einmal", () => {
    const f = forecastContinuation({ ...base, requests: [row("screen-1", "candidate", 1.06), row("screen-1", "judge", 0.02)] });
    expect(f.c_screen_eur).toBeCloseTo(1.06, 9);
    expect(f.candidate_remaining_plan_eur).toBeCloseTo(2 * 1.06 * 1.5, 9);
    expect(f.candidate_plan_total_eur).toBeCloseTo(1.06 * 4, 9);
    expect(f.judge_plan_total_eur).toBeCloseTo(0.02 * 4, 9);
    expect(f.ok).toBe(true);
    expect(f.active_minutes_left).toBe(206);
  });

  it("lehnt ab bei Kandidaten-, Judge- oder Gesamtprognose über der Grenze und bei zu wenig Restzeit", () => {
    expect(forecastContinuation({ ...base, requests: [row("screen-1", "candidate", 2.37)] }).reasons.join()).toMatch(/Kandidatenprognose 9\.48 EUR > 6\.00 EUR/);
    expect(forecastContinuation({ ...base, requests: [row("screen-1", "judge", 0.6)] }).reasons.join()).toMatch(/Judgeprognose 2\.40 EUR > 2\.00 EUR/);
    expect(forecastContinuation({ ...base, requests: [row("screen-1", "candidate", 1.45), row("screen-1", "judge", 0.49), row("screen-1", "setup", 1.3)] }).reasons.join()).toMatch(/Gesamtprognose/);
    expect(forecastContinuation({ ...base, requests: [], activeMinutesUsed: 200, screenActiveMinutes: 30 }).reasons.join()).toMatch(/Zeitplan 60 Min\. > verbleibende aktive Zeit 40 Min\./);
  });

  it("rechnet nach einem Abbruch anteilig für die fehlenden Trials", () => {
    const f = forecastContinuation({ ...base, trialsLeft: 7, requests: [row("screen-1", "candidate", 1), row("verify-1", "candidate", 1.2)] });
    expect(f.candidate_plan_total_eur).toBeCloseTo(2.2 + 1 * 1 * 1.5, 9);
  });
});
