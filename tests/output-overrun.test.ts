// v0.1.4: Routen, die max_tokens nicht einhalten (Befund Grok/xai 2026-12-08, Probe 2026-12-09).
// Reservierung mit Mindest-Output, Überlauf je Request im Kostenbuch, Trial über seinem Outputrahmen endet ohne Bewertung.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FxRate } from "../contracts/index.ts";
import { OUTPUT_OVERRUN_REASON } from "../src/accounting/ledger.ts";
import { reservationNano } from "../src/accounting/usage.ts";
import { type AdapterOutcome, type Grader, runScreen, type ScreenOptions, type TaskAdapter, type TrialContext } from "../src/controller/screen.ts";
import { parseProfile } from "../src/profile/load.ts";
import { outputLimitText } from "../src/reporting/document.ts";
import { loadSuite } from "../src/suite/load.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";
import { createHarness, type Harness, MSG, TEST_PRICE } from "./fakes/harness.ts";

const usage = (p: number, c: number, reasoning = 0) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c, completion_tokens_details: { reasoning_tokens: reasoning } });
const json = (id: string, p: number, c: number, reasoning = 0) => ({ kind: "json" as const, id, usage: usage(p, c, reasoning) });

describe("Proxy und Kostenbuch", () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.cleanup();
  });
  const harness = async (opts: Parameters<typeof createHarness>[0] = {}) => {
    const h = await createHarness(opts);
    harnesses.push(h);
    return h;
  };

  it("ohne Profilwert reserviert der Proxy wie bisher mit max_tokens", async () => {
    const h = await harness();
    const token = h.addTrial();
    h.fake.enqueue(json("g1", 20, 5));
    expect((await h.chat(token, { ...MSG, max_tokens: 1000 })).status).toBe(200);
    const r = h.ledger.listRequests(h.experimentId)[0]!;
    expect(r.reserved_output_tokens).toBe(1000);
    expect(r.reserved_nano).toBe(reservationNano(r.est_input_tokens, 1000, TEST_PRICE));
    expect(r.output_over_limit).toBe(0);
  });

  it("reserviert Kandidaten mit max(max_tokens, Mindest-Output), Judges unverändert; Trialgrenze bleibt max_tokens", async () => {
    const h = await harness({ outputReserveTokens: 36_000 });
    const cand = h.addTrial();
    const judge = h.addTrial({ role: "judge", tokenizerFactor: 1.25 });
    h.fake.enqueue(json("g1", 20, 5), json("g2", 20, 5));
    await h.chat(cand, { ...MSG, max_tokens: 1000 });
    await h.chat(judge, { ...MSG, max_tokens: 1000 });
    const [c, j] = h.ledger.listRequests(h.experimentId);
    expect(c!.max_output_tokens).toBe(1000);
    expect(c!.reserved_output_tokens).toBe(36_000);
    expect(c!.reserved_nano).toBe(reservationNano(c!.est_input_tokens, 36_000, TEST_PRICE));
    expect(j!.reserved_output_tokens).toBe(1000);
    expect(h.fake.requests.map((r) => r.body.max_tokens)).toEqual([1000, 1000]);
  });

  it("markiert Antworten über max_tokens und meldet den Überlauf über den Trialrahmen; der nächste Request wird abgelehnt", async () => {
    const h = await harness({ outputReserveTokens: 36_000 });
    const token = h.addTrial({ max_output_tokens: 16_000 });
    // Route liefert Reasoning über max_tokens hinaus (wie xai: 32.461 bei 12.000)
    h.fake.enqueue(json("g1", 20, 9_000, 8_900), json("g2", 20, 8_000, 7_900));
    await h.chat(token, { ...MSG, max_tokens: 4_000 });
    expect(h.ledger.trialOutputOverrun(h.ledger.listRequests(h.experimentId)[0]!.trial_id)).toBeNull();
    await h.chat(token, { ...MSG, max_tokens: 4_000 });
    const rows = h.ledger.listRequests(h.experimentId);
    expect(rows.map((r) => r.output_over_limit)).toEqual([1, 1]);
    expect(h.ledger.trialOutputOverrun(rows[0]!.trial_id)).toEqual({ used: 17_000, max: 16_000 });
    // Kosten blieben unter der Reservierung: kein Experimentstopp
    expect(h.ledger.getExperiment(h.experimentId)!.halted_reason).toBeNull();
    const third = await h.chat(token, { ...MSG, max_tokens: 4_000 });
    expect(third.status).toBe(403);
    expect((await third.json()).error.code).toBe("output_limit");
  });
});

describe("Screen: Trial über seinem Outputrahmen", () => {
  const FX = FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-10-21T08:00:00Z" });
  const SUITE_DIR = new URL("./fixtures/suite-mini/", import.meta.url).pathname;
  let dir: string;
  let fake: FakeOpenRouter;
  let fakeUrl: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "t01-overrun-"));
    fake = new FakeOpenRouter();
    fakeUrl = await fake.start();
  });
  afterEach(async () => {
    await fake.stop();
    await rm(dir, { recursive: true, force: true });
  });

  class ChatAdapter implements TaskAdapter {
    constructor(private readonly calls: number) {}
    async run(ctx: TrialContext): Promise<AdapterOutcome> {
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
  let graded = 0;
  const grader: Grader = {
    async grade() {
      graded++;
      return { pass: true, detail: "ergebnis.txt" };
    },
  };

  async function options(reserve: number, calls: number): Promise<ScreenOptions> {
    const profile = parseProfile(await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8"));
    profile.outputReserveTokens = reserve;
    const suite = await loadSuite({ dir: SUITE_DIR, devMode: true });
    return {
      profile,
      suite,
      suiteDir: SUITE_DIR,
      price: TEST_PRICE,
      fx: FX,
      apiKey: "sk-test-not-real",
      upstreamBaseUrl: fakeUrl,
      adapters: { pi: new ChatAdapter(calls), pi_container: new ChatAdapter(calls) },
      graders: { A2: grader },
      taskIds: ["A2"],
      planned: { judge_eur: 0, setup_eur: 0 },
      outRoot: dir,
      runner: { version: "0.0.0", commit: "b".repeat(40) },
      reconcileSleep: async () => {},
    };
  }

  it("Abbruch ohne Bewertung (Entscheidung a), Bericht und publication.json weisen die Route aus", async () => {
    graded = 0;
    // A2: Outputrahmen 16.000, 4.000 je Request; die Route liefert 9.000 und 8.000
    fake.enqueue(json("g1", 20, 9_000, 8_900), json("g2", 20, 8_000, 7_900));
    // Der Agent versucht einen dritten Request; der Proxy lehnt ihn ab (Rahmen ausgeschöpft)
    const res = await runScreen(await options(36_000, 3));
    expect(res.trials.map((t) => [t.task_id, t.status])).toEqual([["A2", "limit_stopped"]]);
    expect(res.trials[0]!.reason).toBe(`${OUTPUT_OVERRUN_REASON}: Output 17000 von 16000 Token im Trial`);
    expect(graded).toBe(0);
    expect(res.stop_reason).toBeNull();

    const report = JSON.parse(await readFile(join(res.out_dir, "report.json"), "utf8"));
    expect(report.manifest.output_reserve_tokens).toBe(36_000);
    expect(report.trials[0].output_over_limit).toBe(2);
    expect(await readFile(join(res.out_dir, "requests.csv"), "utf8")).toMatch(/reserved_output_tokens,output_over_limit\n/);
    const summary = (await readFile(join(res.out_dir, "summary.csv"), "utf8")).trim().split("\n");
    const col = (name: string) => summary[1]!.split(",")[summary[0]!.split(",").indexOf(name)];
    expect([col("output_over_limit"), col("status_automatic")]).toEqual(["2", "limit_stopped"]);
    // v0.4.0: Ein überschrittener Outputrahmen ist kein Aufgabenlimit; der Versuch bleibt ohne Bewertung und ohne Vermerk
    expect([col("limit_reached"), col("evaluated")]).toEqual(["false", "false"]);
    const pub = JSON.parse(await readFile(join(res.out_dir, "publication.json"), "utf8"));
    expect(pub.warnings).toContain("Route hält max_tokens nicht ein: 2 Antworten über max_tokens (A2)");
    // v0.2.0: kein Prüfmodus mehr, die inkrementelle Schätzung ist die Regel
    expect(pub.warnings.join(" ")).not.toMatch(/Prüfmodus/);
    const md = await readFile(join(res.out_dir, "report.md"), "utf8");
    expect(md).toContain("2 Antworten über max_tokens");
    // Der Grund trägt die Zahlen schon; die Detailzeile der nachfolgenden Ablehnung entfällt
    expect(md).not.toContain("verbraucht oder reserviert");
    expect(report.rejections.map((x: { code: string }) => x.code)).toEqual(["output_limit"]);
  });

  it("Überlauf je Request ohne Rahmenbruch wird bewertet und nur vermerkt", async () => {
    graded = 0;
    fake.enqueue(json("g1", 20, 5_000, 4_900));
    const res = await runScreen(await options(36_000, 1));
    expect(res.trials[0]!.status).toBe("passed");
    expect(graded).toBe(1);
    const report = JSON.parse(await readFile(join(res.out_dir, "report.json"), "utf8"));
    expect(report.trials[0].output_over_limit).toBe(1);
  });

  it("Methodikzeile", () => {
    expect(outputLimitText(0, 0)).toBe("in allen Antworten eingehalten");
    expect(outputLimitText(0, 36_000)).toBe("in allen Antworten eingehalten; Kosten je Request mit mindestens 36.000 Token Output reserviert (Profil)");
    expect(outputLimitText(3, 36_000)).toMatch(/^Route hält max_tokens nicht ein: 3 Antworten über max_tokens; .*ohne Bewertung als Abbruch/);
  });
});
