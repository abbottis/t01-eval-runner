// Bericht ab v0.4.0 (Plan R5; Konzept v1.7, 6.3, 6.4, 7.2 und 9): Vermerk „Limit erreicht“ mit Punkten, Antworten am
// Höchstwert je Antwort, Funde des Arbeitsordner-Schutzes, Kursdatum, Punkte im Verify-Bericht, Prüfliste.
// Screen mit simulierten Adaptern gegen den simulierten Provider; kein Docker.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FxRate } from "../contracts/index.ts";
import { isEvaluated } from "../src/controller/limit-stop.ts";
import { type AdapterOutcome, type Grader, runScreen, type ScreenOptions, type TaskAdapter, type TrialRecord } from "../src/controller/screen.ts";
import { ARTIFACT_GUARD_FILE } from "../src/grading/artifact-guard.ts";
import { parseProfile } from "../src/profile/load.ts";
import { buildDataset, LIMIT_REACHED_LABEL } from "../src/reporting/dataset.ts";
import { atCapNote, fxAgeDays, tableRow, verifyRow } from "../src/reporting/document.ts";
import { buildReviewList } from "../src/reporting/review.ts";
import { buildVerifySummary } from "../src/reporting/verify-summary.ts";
import { loadSuite } from "../src/suite/load.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";
import { MSG, TEST_PRICE } from "./fakes/harness.ts";

const SUITE_DIR = new URL("./fixtures/suite-mini/", import.meta.url).pathname;
const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });

let dir: string;
let fake: FakeOpenRouter;
let fakeUrl: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-report-v040-"));
  fake = new FakeOpenRouter();
  fakeUrl = await fake.start();
});
afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});

/** Schreibt das Ergebnis, ruft `calls`-mal das Modell und endet regulär. */
const chat = (calls: number): TaskAdapter => ({
  async run(ctx): Promise<AdapterOutcome> {
    await writeFile(join(ctx.workDir, "ergebnis.txt"), "12\n");
    for (let i = 0; i < calls; i++) {
      const r = await fetch(`${ctx.proxyBaseUrl}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ctx.token}` }, body: JSON.stringify({ ...MSG, max_tokens: ctx.maxOutputTokensPerRequest }) });
      if (r.status === 403) return { kind: "limit_stopped", reason: (await r.json()).error.code };
    }
    return { kind: "completed" };
  },
});

const passGrader = (extra?: (workDir: string) => Promise<void>): Grader => ({
  async grade({ workDir }) {
    await extra?.(workDir);
    return { pass: true, detail: "ergebnis.txt stimmt", score: { total: 20, max_points: 20, pass_threshold: 16, open_criteria: [], unaccounted_points: 0, critical: [] } };
  },
});

async function options(over: Partial<ScreenOptions> = {}): Promise<ScreenOptions> {
  return {
    profile: parseProfile(await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8")),
    suite: await loadSuite({ dir: SUITE_DIR, devMode: true }),
    suiteDir: SUITE_DIR,
    price: TEST_PRICE,
    fx: FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-10-21T08:00:00Z" }),
    apiKey: "sk-test-not-real",
    upstreamBaseUrl: fakeUrl,
    adapters: { pi: chat(1), pi_container: chat(1) },
    graders: { A2: passGrader(), A6: passGrader() },
    planned: { judge_eur: 0, setup_eur: 0 },
    outRoot: dir,
    runner: { version: "0.0.0", commit: "b".repeat(40) },
    reconcileSleep: async () => {},
    taskIds: ["A2"],
    ...over,
  };
}

const csv = async (outDir: string) => {
  const lines = (await readFile(join(outDir, "summary.csv"), "utf8")).trim().split("\n");
  return (name: string) => lines[1]!.split(",")[lines[0]!.split(",").indexOf(name)];
};

describe("Antworten am Höchstwert je Antwort (Konzept 7.2)", () => {
  it("zählt sie je Versuch und davon die ohne Text und ohne Werkzeugaufruf; der Versuch selbst bleibt regulär", async () => {
    fake.enqueue(
      { kind: "json", id: "g-1", usage: usage(20, 5), finishReason: "length", content: "" },
      { kind: "json", id: "g-2", usage: usage(20, 5), finishReason: "length", content: "abgeschnitt" },
      { kind: "json", id: "g-3", usage: usage(20, 5) },
    );
    const res = await runScreen(await options({ adapters: { pi: chat(3) } }));
    expect(res.trials[0]!.status).toBe("passed");

    const report = JSON.parse(await readFile(join(res.out_dir, "report.json"), "utf8"));
    expect(report.trials[0]).toMatchObject({ responses_at_cap: 2, responses_without_content: 1 });
    const col = await csv(res.out_dir);
    expect([col("responses_at_cap"), col("responses_without_content"), col("limit_reached")]).toEqual(["2", "1", "false"]);
    const md = await readFile(join(res.out_dir, "report.md"), "utf8");
    expect(md).toContain("bestanden; 2 Antworten am Höchstwert je Antwort, davon 1 ohne Text und ohne Werkzeugaufruf");
    expect(md).toContain("**Antworten am Höchstwert:** 2 Antworten am Höchstwert je Antwort, davon 1 ohne Text und ohne Werkzeugaufruf (A2)");
    const pub = JSON.parse(await readFile(join(res.out_dir, "publication.json"), "utf8"));
    expect(pub.warnings).toContain("2 Kandidatenantwort(en) endeten am Höchstwert je Antwort, davon 1 ohne Text und ohne Werkzeugaufruf (A2)");
  });

  it("ohne solche Antworten steht das ausdrücklich in der Methodik und nicht in den Warnungen", async () => {
    fake.enqueue({ kind: "json", id: "g-1", usage: usage(20, 5) });
    const res = await runScreen(await options());
    const md = await readFile(join(res.out_dir, "report.md"), "utf8");
    expect(md).toContain("**Antworten am Höchstwert:** keine Kandidatenantwort endete am Höchstwert je Antwort");
    expect(md).toContain("Ein Versuch am Aufgabenlimit wird vollständig bewertet und zählt nicht als bestanden („Limit erreicht“): kein Versuch.");
    const pub = JSON.parse(await readFile(join(res.out_dir, "publication.json"), "utf8"));
    expect(pub.warnings.filter((w: string) => /Höchstwert|Aufgabenlimit|Schutz der Prüfung|Kurs vom/.test(w))).toEqual([]);
    expect(atCapNote(1, 0)).toBe("1 Antwort am Höchstwert je Antwort");
  });
});

describe("Schutz der Prüfung im Bericht (Konzept 6.4, Abnahmetest 49)", () => {
  it("Funde aus dem Protokoll des Schutzes stehen am Versuch, in der Methodik und in den Warnungen", async () => {
    // Das Protokoll schreibt im echten Lauf die Hülle um den Prüferlauf (tests/artifact-guard.test.ts); hier zählt der Weg in den Bericht
    const withFinding = passGrader(async (workDir) => {
      const out = join(dirname(workDir), "grade", "1");
      await mkdir(out, { recursive: true });
      await writeFile(join(out, ARTIFACT_GUARD_FILE), JSON.stringify({ schema: "artifact-guard.v1", task_id: "A2", findings: [{ path: "metrics.csv", kind: "symlink_absolute", target: "/suite/reference/x.csv", removed: true }, { path: "b", kind: "symlink_outside", target: "../../x", removed: true }] }));
    });
    fake.enqueue({ kind: "json", id: "g-1", usage: usage(20, 5) });
    const res = await runScreen(await options({ graders: { A2: withFinding } }));
    expect(res.trials[0]).toMatchObject({ status: "passed", diagnostics: { guard: { removed: 2, left: 0 } } });
    const col = await csv(res.out_dir);
    expect([col("guard_removed"), col("guard_left")]).toEqual(["2", "0"]);
    const md = await readFile(join(res.out_dir, "report.md"), "utf8");
    const trialId = res.trials[0]!.trial_id!;
    expect(md).toContain("bestanden; Schutz der Prüfung: 2 Einträge aus dem Arbeitsordner entfernt");
    expect(md).toContain(`und Sonderdateien entfernt: 2 Einträge aus dem Arbeitsordner entfernt (${trialId}). Keine Aufgabe dieses Laufs verlangt einen Ausführungsschritt`);
    const pub = JSON.parse(await readFile(join(res.out_dir, "publication.json"), "utf8"));
    expect(pub.warnings).toContain(`Schutz der Prüfung: 2 Einträge aus dem Arbeitsordner entfernt (${trialId})`);
  });
});

describe("Kursdatum (--fx-date)", () => {
  it("steht in der Preiszeile; ein Kurs, der beim Lauf älter als sieben Tage war, ist eine Warnung", async () => {
    fake.enqueue({ kind: "json", id: "g-1", usage: usage(20, 5) });
    const old = new Date(Date.now() - 22 * 86_400_000).toISOString().slice(0, 10);
    const res = await runScreen(await options({ fx: FxRate.parse({ eur_per_usd: 0.9, source: "EZB-Referenzkurs", retrieved_at: new Date().toISOString(), rate_date: old }) }));
    const md = await readFile(join(res.out_dir, "report.md"), "utf8");
    expect(md).toContain(`(EZB-Referenzkurs, Kurs vom ${old})`);
    const pub = JSON.parse(await readFile(join(res.out_dir, "publication.json"), "utf8"));
    expect(pub.warnings).toContain(`Kurs vom ${old} war beim Lauf 22 Tage alt`);
  });

  it("ein frischer Kurs warnt nicht; ohne Datum gibt es weder Angabe noch Warnung", () => {
    const m = (rate_date?: string) => ({ fx: FxRate.parse({ eur_per_usd: 0.9, source: "t", retrieved_at: "2027-01-01T10:00:00Z", ...(rate_date ? { rate_date } : {}) }), generated_at: "2027-01-08T09:00:00Z" });
    expect(fxAgeDays(m("2027-01-01"))).toBe(7);
    expect(fxAgeDays(m("2027-01-08"))).toBe(0);
    expect(fxAgeDays(m())).toBeNull();
    expect(() => FxRate.parse({ eur_per_usd: 0.9, source: "t", retrieved_at: "2027-01-01T10:00:00Z", rate_date: "01.01.2027" })).toThrow();
  });
});

// ---------- Datensatz, Tabellenzeile, Verify-Übersicht, Prüfliste ----------

const judging = (review: "automatic" | "needs_review", total: number) => ({
  pair_id: "p", pair_version: "1", prompt_sha256: [], skipped: null, votes: [],
  result: {
    pass: review === "automatic" ? total >= 16 : null, review_status: review, total, technical_points: 8, max_points: 20, pass_threshold: 16,
    per_judge: [{ judge_id: "a", status: "valid", total, pass: true }, { judge_id: "b", status: "valid", total, pass: true }], total_diff: 0,
    criteria: [], open_criteria: [], criterion_conflicts: review === "needs_review" ? ["C7"] : [], critical: [], critical_flags: [], borderline: false,
    review_reasons: review === "needs_review" ? ["criterion_conflict C7"] : [], detail: "",
  },
});
const rec = (i: number, over: Partial<TrialRecord>): TrialRecord => ({
  task_id: "A2", title: "Marketing", area: "knowledge_work", trial_id: `t${i}`, status: "passed", reason: null, started_at: null, finished_at: null, elapsed_ms: 60_000, grade: null, ...over,
});
const limitRec = (i: number, review: "automatic" | "needs_review", total: number) =>
  rec(i, { status: "limit_stopped", reason: "request_limit", diagnostics: { limit_reached: true }, grade: { pass: total >= 16, judging: judging(review, total) } as never });

describe("Datensatz und Tabellen: Limit erreicht", () => {
  const records = [
    rec(1, { status: "passed", grade: { pass: true, judging: judging("automatic", 18) } as never }),
    limitRec(2, "automatic", 17),
    limitRec(3, "needs_review", 9),
    rec(4, { status: "limit_stopped", reason: "budget_role" }),
    rec(5, { status: "limit_stopped", reason: "input_limit; Arbeitsstand nicht bewertet (Grader-Fehler: Exit 1)", diagnostics: { limit_reached: true } }),
  ];
  const ds = buildDataset(records, null, null, new Map());

  it("Abdeckung: bewertete Versuche am Limit zählen, unbewertete und Budgetstopps nicht", () => {
    expect(records.map(isEvaluated)).toEqual([true, true, true, false, false]);
    expect(ds.rows.map((r) => [r.status_label, r.limit_reached, r.evaluated, r.aborted, r.score])).toEqual([
      ["bestanden", false, true, false, 18],
      [LIMIT_REACHED_LABEL, true, true, true, 17],
      [LIMIT_REACHED_LABEL, true, true, true, 9],
      ["abgebrochen", false, false, true, null],
      [LIMIT_REACHED_LABEL, true, false, true, null],
    ]);
    expect(ds.areas[0]).toMatchObject({ passed: 1, aborted: 4, limit_reached: 3 });
  });

  it("Tabellenzeile: Vermerk, Grund, Punkte und der Hinweis, dass der Versuch nicht als bestanden zählt", () => {
    const cells = tableRow(ds.rows[1]!);
    expect(cells[1]).toBe("Limit erreicht (request_limit); Arbeitsstand bewertet, zählt nicht als bestanden");
    expect(cells[3]).toBe("17/20");
    // Ohne Bewertung kein Hinweis auf Punkte und keine Punkte
    expect(tableRow(ds.rows[4]!)[1]).toBe("Limit erreicht (input_limit; Arbeitsstand nicht bewertet (Grader-Fehler: Exit 1))");
    expect(tableRow(ds.rows[4]!)[3]).toBe("–");
    expect(tableRow(ds.rows[3]!)[1]).toBe("abgebrochen (budget_role)");
  });

  it("Verify-Übersicht: Versuche am Limit sind gekennzeichnet, Punkte mit Median und Spanne über die Versuche mit Endwert", () => {
    const [v] = buildVerifySummary(ds);
    expect(v).toMatchObject({ attempts: 5, passed: 1, aborted: 4, limit_reached: 3, budget_stops: 1, score: { median: 17, min: 9, max: 18, n: 3 }, score_known_attempts: 3 });
    const cells = verifyRow(v!);
    expect(cells[1]).toBe("1 von 5, 3 am Limit");
    expect(cells[2]).toBe("1: bestanden, 2: Limit erreicht, 3: Limit erreicht, 4: abgebrochen (Budget), 5: Limit erreicht");
    expect(cells[3]).toBe("17 (9 bis 18) (3 von 5 Versuchen mit Endwert)");
  });

  it("Prüfliste: ein Versuch am Limit steht in der Liste, ist aber kein Pflichtfall, weil das Ergebnis feststeht", () => {
    const pending = rec(6, { status: "pending_review", grade: { pass: null, judging: judging("needs_review", 15) } as never });
    const list = buildReviewList([...records, pending], { current: null });
    expect(list.items.map((i) => i.trial_id)).toEqual(["t1", "t2", "t3", "t6"]);
    expect(list.items.find((i) => i.trial_id === "t3")).toMatchObject({ status: "limit_stopped", review_status: "needs_review" });
    expect(list.must_review).toEqual(["t6"]);
  });
});
