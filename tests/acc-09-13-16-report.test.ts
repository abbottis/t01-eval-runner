// Abnahmetests 9 und 16: Kostenberechnung und Bericht offline aus Rohdaten, ohne LLM- oder Netzaufruf.
// Abnahmetest 13 (Berichtsteil): not_run, Fehlschlag und Infrastrukturfehler getrennt ausgewiesen.
// Abnahmetest 42 (Berichtsteil): Ergebnis trägt Suite- und Runnerstand.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FxRate } from "../contracts/index.ts";
import { Ledger } from "../src/accounting/ledger.ts";
import { buildReport, type RunManifest, writeReport } from "../src/reporting/report.ts";
import { createHarness, type Harness, MSG, TEST_PRICE } from "./fakes/harness.ts";

let h: Harness;
afterEach(async () => {
  vi.unstubAllGlobals();
  await h.cleanup();
});

const manifest = (provenance: RunManifest["suite"]["provenance"]): RunManifest => ({
  runner_version: "0.0.0",
  runner_commit: "b".repeat(40),
  suite: { suite_id: "t01-dev-fixture", suite_version: "0.0.0-dev", package_sha256: "c".repeat(64), provenance },
  profile_id: "candidate-example",
  model: "author/model-a",
  price: TEST_PRICE,
  fx: FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-10-19T08:00:00Z" }),
  generated_at: "2026-10-19T09:00:00Z",
});

async function populate(): Promise<void> {
  const a = h.addTrial({ trial_id: "t-ok" });
  const b = h.addTrial({ trial_id: "t-open" });
  h.addTrial({ trial_id: "t-infra" });
  h.addTrial({ trial_id: "t-never" });
  h.fake.enqueue(
    { kind: "json", id: "g-1", usage: { prompt_tokens: 20, completion_tokens: 50, cost: 0.00105 } },
    { kind: "stream_abort", id: "g-2" },
  );
  await h.chat(a, { ...MSG, max_tokens: 100 });
  await (await h.chat(b, { ...MSG, max_tokens: 100, stream: true })).text();
}

describe("Offline-Bericht", () => {
  it("entsteht ohne Netz und ist bei gleichen Rohdaten identisch", async () => {
    h = await createHarness();
    await populate();
    await h.proxy.close();

    // Jeder Netzaufruf würde den Test scheitern lassen
    const fetchSpy = vi.fn(() => {
      throw new Error("Netzaufruf im Offline-Bericht");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const statuses = { "t-ok": "failed", "t-open": "limit_stopped", "t-infra": "infra_error" } as const;
    const reopened = new Ledger(h.ledgerPath); // wie ein späterer, unabhängiger Prozess
    const first = buildReport(reopened, h.experimentId, manifest({ mode: "locked", release: "v0.0.1", commit: "a".repeat(40) }), statuses);
    const files1 = await writeReport(join(h.dir, "r1"), first);
    const second = buildReport(reopened, h.experimentId, manifest({ mode: "locked", release: "v0.0.1", commit: "a".repeat(40) }), statuses);
    const files2 = await writeReport(join(h.dir, "r2"), second);
    reopened.close();

    expect(fetchSpy).not.toHaveBeenCalled();
    for (let i = 0; i < files1.length; i++) {
      expect(await readFile(files2[i]!, "utf8")).toBe(await readFile(files1[i]!, "utf8"));
    }

    // Abnahmetest 13: Status getrennt, nie gestartete Trials als not_run
    expect(first.status_counts).toEqual({ passed: 0, failed: 1, limit_stopped: 1, infra_error: 1, not_run: 1, pending_review: 0 });

    // Offene Abrechnung: Werte unbekannt statt 0, Reservierung im Budget sichtbar
    const open = first.trials.find((t) => t.trial_id === "t-open")!;
    expect(open).toMatchObject({ open_requests: 1, input_tokens: null, cost_usd: null, cost_sources: ["pending"] });
    expect(first.budget.total.open_usd).toBeGreaterThan(0);
    const ok = first.trials.find((t) => t.trial_id === "t-ok")!;
    expect(ok).toMatchObject({ requests: 1, input_tokens: 20, output_tokens: 50, reasoning_tokens: null, cost_usd: 0.00105 });

    // Abnahmetest 42: Stand im Ergebnis
    const json = JSON.parse(await readFile(files1[0]!, "utf8"));
    expect(json.manifest.suite.provenance.commit).toBe("a".repeat(40));
    expect(json.manifest.runner_commit).toBe("b".repeat(40));

    const md = await readFile(files1[2]!, "utf8");
    expect(md).toContain("Release v0.0.1");
    expect(md).toContain("| t-open | A2 | candidate | limit_stopped | 1 | unbekannt | unbekannt | unbekannt | 0 | 0 | unbekannt | 1 | pending |");

    const csv = (await readFile(files1[1]!, "utf8")).trim().split("\n");
    expect(csv).toHaveLength(3); // Kopf + zwei Requests
  });

  it("kennzeichnet einen unveröffentlichten Suitestand", async () => {
    h = await createHarness();
    const data = buildReport(h.ledger, h.experimentId, manifest({ mode: "dev_unreleased", path: "/tmp/suite" }), {});
    const files = await writeReport(join(h.dir, "dev"), data);
    expect(await readFile(files[2]!, "utf8")).toContain("UNVERÖFFENTLICHTER Entwicklungsstand");
  });
});

