// C.3a auf dem Mac: Kalibrierlauf mit Fixture-Kalibrierset, Grader und Judge-Material im Container ohne Netz.
// Braucht Docker (npm run test:mac). Simulierter Provider, keine Kosten.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FxRate, RoutePrice } from "../contracts/index.ts";
import { parseCalibrationConfig } from "../src/calibration/config.ts";
import { runCalibration } from "../src/calibration/run.ts";
import { DockerGraderRunner } from "../src/grading/docker-runner.ts";
import { docker } from "../src/sandbox/docker.ts";
import { loadSuite } from "../src/suite/load.ts";
import { buildCalibrationSuite, DEFAULT_ITEMS, FULL, voteBody } from "./fakes/calibration-fixture.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";

const FX = FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-11-08T08:00:00Z" });
const PRICE = RoutePrice.parse({ currency: "USD", unit: "per_million_tokens", input: 1, output: 4, source: "test-fixture", retrieved_at: "2026-11-08T08:00:00Z" });
const CONFIG = parseCalibrationConfig("calibration_config_version: 1\nprovider: {adapter: openrouter, base_url: \"https://openrouter.ai/api/v1\", api_key_env: OPENROUTER_API_KEY}\nbudget_eur: 10\ntokenizer_factor: null\nrepeats: 3\nmax_minutes: 30\n");

let dir: string;
let fake: FakeOpenRouter;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-calibration-mac-"));
  fake = new FakeOpenRouter();
  await fake.start();
});
afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});

describe("calibrate mit DockerGraderRunner", () => {
  it("bewertet alle Fixture-Artefakte dreimal mit beiden Judges; Grader-Container sind danach entfernt", async () => {
    const suiteDir = await buildCalibrationSuite(dir);
    for (let i = 0; i < DEFAULT_ITEMS.length * 3 * 2; i++) {
      fake.enqueue({ kind: "json", id: `g-${i}`, usage: { prompt_tokens: 400, completion_tokens: 200, total_tokens: 600 }, content: JSON.stringify(voteBody(FULL)) });
    }
    const res = await runCalibration({
      suite: await loadSuite({ dir: suiteDir, devMode: true }),
      suiteDir,
      config: CONFIG,
      mode: "kalibrierung",
      fx: FX,
      apiKey: "sk-test-not-real",
      upstreamBaseUrl: fake.baseUrl,
      judgePrices: { "judge-a": PRICE, "judge-b": PRICE },
      graderRunner: new DockerGraderRunner(),
      outRoot: join(dir, "runs"),
      runner: { version: "0.0.0", commit: "c".repeat(40) },
      reconcileSleep: async () => {},
    });
    expect(res.stop_reason).toBeNull();
    expect(res.report.items.every((i) => i.error === null)).toBe(true);
    expect(fake.completionCount).toBe(42);
    expect(res.report.vote_checks.every((v) => v.validity === "valid" && v.evidence_found === 7)).toBe(true);
    // a1-f3: deterministischer Fehler aus dem Grader-Container, trotzdem von den Judges bewertet
    const f3 = (await readFile(join(res.out_dir, "votes.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l)).filter((j) => j.item_id === "a1-f3");
    expect(f3).toHaveLength(3);
    expect(f3[0].result.critical).toContainEqual(expect.objectContaining({ id: "det-fehler", source: "deterministic" }));
    expect((await docker(["ps", "-aq", "--filter", "label=t01.role=grader"])).stdout.toString().trim()).toBe("");
  }, 300_000);
});
