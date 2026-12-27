// v0.3.0: Schlussabrechnung offener Requests über den Restverbrauch eines exklusiven Keys (Konzept 1.6, 7.4 Punkt 6).
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KEY_RESIDUAL_MIN_WAIT_MS, planKeyResidual } from "../src/accounting/key-settlement.ts";
import { Ledger } from "../src/accounting/ledger.ts";
import { usdToNano } from "../src/accounting/money.ts";
import { runSettleOpen } from "../src/cli/settle-open-run.ts";
import { buildReport } from "../src/reporting/report.ts";
import { FakeOpenRouter } from "./fakes/fake-openrouter.ts";

const T0 = Date.parse("2026-12-23T13:30:00Z");
const LATER = T0 + KEY_RESIDUAL_MIN_WAIT_MS + 60_000;
const KEY = "sk-or-v1-testnotreal0000000000";

let dir: string;
let fake: FakeOpenRouter;
let baseUrl: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "t01-settle-"));
  fake = new FakeOpenRouter();
  baseUrl = await fake.start();
  await writeFile(join(dir, ".env-test"), `OPENROUTER_API_KEY=${KEY}\n`);
});
afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});

const usage = (i: number, o: number, cost: number) => ({ input_tokens: i, output_tokens: o, reasoning_tokens: null, cached_input_tokens: null, cache_write_tokens: null, cost_usd: cost });

/** Kostenbuch wie nach dem Grok-Screen: ein abgerechneter Kandidaten- und ein Judge-Request, zwei offene ohne Generation-ID. */
function seedLedger(path: string): { open: string[] } {
  const l = new Ledger(path);
  l.ensureExperiment({ experiment_id: "exp-x", budget_eur: { candidate: 6, judge: 2, setup: 0.25, max_total: 9 }, eur_per_usd: 0.9, fx_source: "test" });
  for (const [id, role] of [["t-A1", "candidate"], ["t-A2", "candidate"], ["t-J", "judge"]] as const) {
    l.registerTrial({ trial_id: id, experiment_id: "exp-x", run_id: "screen-x", task_id: id.slice(2), role, model: "m", max_requests: 9, max_input_tokens: 1e6, max_output_tokens: 1e6, deadline_ms: T0 + 3_600_000 });
  }
  const res = (trial: string, nano: number) => {
    const r = l.reserve({ trial_id: trial, stage_id: null, est_input_tokens: 100, max_output_tokens: 100, reserved_nano: nano, now_ms: T0 });
    if (!r.ok) throw new Error(r.message);
    return r.request_id;
  };
  const a = res("t-A2", usdToNano(1.2));
  l.settle(a, { usage: usage(100, 50, 1.0), cost_nano: usdToNano(1.0), cost_source: "measured", generation_id: "g-1", raw_usage: null, now_ms: T0 });
  const j = res("t-J", usdToNano(0.2));
  l.settle(j, { usage: usage(100, 10, 0.1), cost_nano: usdToNano(0.1), cost_source: "measured", generation_id: "g-2", raw_usage: null, now_ms: T0 });
  const o1 = res("t-A1", usdToNano(1.0));
  const o2 = res("t-A1", usdToNano(0.5));
  l.markPending(o2, { generation_id: null, error: "Stream abgebrochen: Trial-Deadline erreicht", now_ms: T0 });
  l.close();
  return { open: [o1, o2] };
}

/** Kostenbuch auf den Stand v0.2.0 zurückbauen: CHECK ohne key_residual */
function downgradeSchema(path: string): void {
  const db = new DatabaseSync(path);
  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'requests'").get() as { sql: string }).sql;
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA writable_schema = ON;");
  db.prepare("UPDATE sqlite_master SET sql = ? WHERE name = 'requests'").run(sql.replace(",'key_residual'", ""));
  db.exec("PRAGMA writable_schema = OFF;");
  db.close();
}

describe("planKeyResidual", () => {
  const rows = () => {
    const p = join(dir, "l.sqlite");
    seedLedger(p);
    const l = new Ledger(p);
    const r = l.listRequests("exp-x");
    const last = l.lastActivityMs("exp-x");
    l.close();
    return { r, last };
  };

  it("verteilt den Rest im Verhältnis der Reservierungen, Summe exakt", () => {
    const { r, last } = rows();
    const plan = planKeyResidual("exp-x", r, { usage_usd: 1.176, byok_usage_usd: 0 }, { now_ms: LATER, key_exclusive: true, last_activity_ms: last });
    expect(plan.ok).toBe(true);
    expect(plan.settled_nano).toBe(usdToNano(1.1));
    expect(plan.residual_nano).toBe(usdToNano(0.076));
    expect(plan.allocations.map((a) => a.cost_nano).sort((a, b) => b - a)).toEqual([50_666_667, 25_333_333]);
    expect(plan.allocations.reduce((s, a) => s + a.cost_nano, 0)).toBe(plan.residual_nano);
  });

  it("bucht nicht ohne Bestätigung, zu früh, bei BYOK, bei Rest unter null oder über den Reservierungen", () => {
    const { r, last } = rows();
    const base = { now_ms: LATER, key_exclusive: true, last_activity_ms: last };
    expect(planKeyResidual("exp-x", r, { usage_usd: 1.176, byok_usage_usd: 0 }, { ...base, key_exclusive: false }).reasons[0]).toMatch(/--key-exclusive/);
    expect(planKeyResidual("exp-x", r, { usage_usd: 1.176, byok_usage_usd: 0 }, { ...base, now_ms: T0 + 60_000 }).reasons[0]).toMatch(/weniger als 30 Minuten/);
    expect(planKeyResidual("exp-x", r, { usage_usd: 1.176, byok_usage_usd: 0.2 }, base).reasons[0]).toMatch(/BYOK/);
    expect(planKeyResidual("exp-x", r, { usage_usd: 1.05, byok_usage_usd: 0 }, base).reasons[0]).toMatch(/unter der abgerechneten Summe/);
    expect(planKeyResidual("exp-x", r, { usage_usd: 3, byok_usage_usd: 0 }, base).reasons[0]).toMatch(/über den offenen Reservierungen/);
    for (const u of [1.05, 3]) expect(planKeyResidual("exp-x", r, { usage_usd: u, byok_usage_usd: 0 }, base).allocations).toEqual([]);
  });

  it("wertet eine Rundungsdifferenz knapp unter null als Rest 0", () => {
    const { r, last } = rows();
    const plan = planKeyResidual("exp-x", r, { usage_usd: 1.1 - 5e-7, byok_usage_usd: null }, { now_ms: LATER, key_exclusive: true, last_activity_ms: last });
    expect(plan.ok).toBe(true);
    expect(plan.residual_nano).toBe(0);
    expect(plan.allocations.every((a) => a.cost_nano === 0)).toBe(true);
  });
});

describe("npm run settle-open", () => {
  const argv = (...extra: string[]) => ["--run", dir, "--key-file", join(dir, ".env-test"), "--base-url", baseUrl, ...extra];
  const quiet = { log: () => {}, err: () => {} };

  it("sichert das Kostenbuch, baut ein altes Schema um, bucht key_residual und schreibt settlement.json", async () => {
    const { open } = seedLedger(join(dir, "ledger.sqlite"));
    downgradeSchema(join(dir, "ledger.sqlite"));
    fake.key = { status: 200, body: { data: { usage: 1.176, byok_usage: 0, limit_remaining: 8.8 } } };
    const logs: string[] = [];
    expect(await runSettleOpen(argv("--key-exclusive"), { fetchImpl: fetch, now: () => LATER, log: (s) => logs.push(s), err: () => {} })).toBe(0);

    const files = await readdir(dir);
    const bak = files.find((f) => /^ledger\.sqlite\.bak\.\d{8}-\d{6}$/.test(f));
    expect(bak).toBeDefined();
    // Die Sicherung ist der Stand vor der Buchung
    const old = new Ledger(join(dir, bak!));
    expect(old.listRequests("exp-x").filter((r) => r.status !== "settled")).toHaveLength(2);
    old.close();

    const l = new Ledger(join(dir, "ledger.sqlite"));
    const rows = l.listRequests("exp-x");
    for (const id of open) {
      const r = rows.find((x) => x.request_id === id)!;
      expect(r).toMatchObject({ status: "settled", cost_source: "key_residual", input_tokens: null, output_tokens: null });
      expect(r.error).toMatch(/Key-Restverbrauch/);
    }
    // Bestehende Zeilen unverändert, Bericht ohne offene Beträge, Gesamtsumme = Key-Verbrauch
    expect(rows.filter((r) => r.cost_source === "measured")).toHaveLength(2);
    const report = buildReport(l, "exp-x", {} as never, {});
    expect(report.budget.total.open_usd).toBe(0);
    expect(report.budget.total.settled_usd).toBeCloseTo(1.176, 9);
    const a1 = report.trials.find((t) => t.trial_id === "t-A1")!;
    expect(a1).toMatchObject({ open_requests: 0, input_tokens: null, cost_sources: ["key_residual"] });
    l.close();

    const s = JSON.parse(await readFile(join(dir, "settlement.json"), "utf8"));
    expect(s).toMatchObject({ booked: true, key_exclusive_confirmed: true, key_usage_usd: 1.176, settled_usd: 1.1, open_requests: 2, backup: bak });
    expect(s.residual_usd).toBeCloseTo(0.076, 9);
    expect(JSON.stringify(s)).not.toContain(KEY);
    expect(logs.join("\n")).not.toContain(KEY);

    // Zweiter Aufruf ohne neue offene Requests bucht nichts und schreibt keine Datei
    const errs: string[] = [];
    expect(await runSettleOpen(argv("--key-exclusive"), { fetchImpl: fetch, now: () => LATER, log: () => {}, err: (x) => errs.push(x) })).toBe(3);
    expect(errs.join()).toMatch(/keine offenen Requests/);
    expect((await readdir(dir)).includes("settlement-2.json")).toBe(false);
  });

  it("bucht eine Folgeabrechnung nur für den neuen Rest und lässt den ersten Nachweis unverändert (v0.3.1)", async () => {
    const path = join(dir, "ledger.sqlite");
    seedLedger(path);
    fake.key = { status: 200, body: { data: { usage: 1.176, byok_usage: 0 } } };
    expect(await runSettleOpen(argv("--key-exclusive"), { fetchImpl: fetch, now: () => LATER, ...quiet })).toBe(0);
    const first = await readFile(join(dir, "settlement.json"), "utf8");

    // Verify-Fortsetzung im selben Kostenbuch: ein abgerechneter und ein offener Request
    const T1 = LATER + 3_600_000;
    const l = new Ledger(path);
    l.registerTrial({ trial_id: "t-r2-A1", experiment_id: "exp-x", run_id: "verify-x", task_id: "A1", role: "candidate", model: "m", max_requests: 9, max_input_tokens: 1e6, max_output_tokens: 1e6, deadline_ms: T1 + 3_600_000 });
    const s1 = l.reserve({ trial_id: "t-r2-A1", stage_id: null, est_input_tokens: 100, max_output_tokens: 100, reserved_nano: usdToNano(0.5), now_ms: T1 });
    const s2 = l.reserve({ trial_id: "t-r2-A1", stage_id: null, est_input_tokens: 100, max_output_tokens: 100, reserved_nano: usdToNano(0.46), now_ms: T1 });
    if (!s1.ok || !s2.ok) throw new Error("Reservierung");
    l.settle(s1.request_id, { usage: usage(100, 50, 0.3), cost_nano: usdToNano(0.3), cost_source: "measured", generation_id: "g-3", raw_usage: null, now_ms: T1 });
    l.close();

    // Zu früh nach dem letzten Request: keine Buchung
    fake.key = { status: 200, body: { data: { usage: 1.506, byok_usage: 0 } } };
    expect(await runSettleOpen(argv("--key-exclusive"), { fetchImpl: fetch, now: () => T1 + 60_000, ...quiet })).toBe(3);
    const logs: string[] = [];
    const LATER2 = T1 + KEY_RESIDUAL_MIN_WAIT_MS + 120_000;
    expect(await runSettleOpen(argv("--key-exclusive"), { fetchImpl: fetch, now: () => LATER2, log: (x) => logs.push(x), err: () => {} })).toBe(0);

    expect(await readFile(join(dir, "settlement.json"), "utf8")).toBe(first);
    const second = JSON.parse(await readFile(join(dir, "settlement-2.json"), "utf8"));
    // Rest = 1,506 − (1,1 + 0,076 erste Abrechnung + 0,3) = 0,03 USD, nur auf den neuen offenen Request
    expect(second).toMatchObject({ booked: true, settlement_index: 2, previous_settlements: ["settlement.json"], open_requests: 1 });
    expect(second.residual_usd).toBeCloseTo(0.03, 9);
    expect(second.allocations).toHaveLength(1);
    expect(second.allocations[0].request_id).toBe(s2.request_id);
    const baks = (await readdir(dir)).filter((f) => f.includes(".bak."));
    expect(baks).toHaveLength(2);
    expect(baks).toContain(second.backup);

    const l2 = new Ledger(path);
    expect(l2.listRequests("exp-x").filter((r) => r.status !== "settled")).toHaveLength(0);
    const report = buildReport(l2, "exp-x", {} as never, {});
    expect(report.budget.total.settled_usd).toBeCloseTo(1.506, 9);
    // Bericht nur über den Verify-Lauf bzw. nur über den ersten Lauf (v0.3.2)
    const verifyOnly = buildReport(l2, "exp-x", {} as never, {}, { run: { run_id: "verify-x", stop_reason: null } });
    expect(verifyOnly.budget.total.settled_usd).toBeCloseTo(0.33, 9);
    const firstRun = verifyOnly.budget.excluded_runs!;
    expect(firstRun).toHaveLength(1);
    const screenOnly = buildReport(l2, "exp-x", {} as never, {}, { run: { run_id: firstRun[0]!, stop_reason: null } });
    expect(screenOnly.budget.total.settled_usd).toBeCloseTo(1.176, 9);
    l2.close();
    const { loadSettlements } = await import("../src/accounting/settlement-files.ts");
    expect((await loadSettlements(dir)).map((x) => x.file)).toEqual(["settlement.json", "settlement-2.json"]);
    const { keyResidualWarning, settlementsInReport } = await import("../src/reporting/bundle.ts");
    const booked = await loadSettlements(dir);
    expect(settlementsInReport(booked, report.requests).map((x) => x.file)).toEqual(["settlement.json", "settlement-2.json"]);
    expect(settlementsInReport(booked, screenOnly.requests).map((x) => x.file)).toEqual(["settlement.json"]);
    expect(settlementsInReport(booked, verifyOnly.requests).map((x) => x.file)).toEqual(["settlement-2.json"]);
    expect(keyResidualWarning(await loadSettlements(dir))).toMatch(/settlement\.json vom .* UTC: 0\.076000 USD auf 2 Request\(s\); settlement-2\.json vom .* UTC: 0\.030000 USD auf 1 Request\(s\)$/);
  });

  it("bucht im Probelauf und bei Ablehnung nichts", async () => {
    seedLedger(join(dir, "ledger.sqlite"));
    fake.key = { status: 200, body: { data: { usage: 1.176, byok_usage: 0 } } };
    expect(await runSettleOpen(argv("--key-exclusive", "--dry-run"), { fetchImpl: fetch, now: () => LATER, ...quiet })).toBe(0);
    expect(await runSettleOpen(argv(), { fetchImpl: fetch, now: () => LATER, ...quiet })).toBe(3);
    const errs: string[] = [];
    expect(await runSettleOpen(argv("--key-exclusive"), { fetchImpl: fetch, now: () => T0 + 60_000, log: () => {}, err: (s) => errs.push(s) })).toBe(3);
    expect(errs.join()).toMatch(/30 Minuten/);
    const files = await readdir(dir);
    expect(files.some((f) => f.includes(".bak.") || f === "settlement.json")).toBe(false);
    const l = new Ledger(join(dir, "ledger.sqlite"));
    expect(l.listRequests("exp-x").filter((r) => r.status !== "settled")).toHaveLength(2);
    l.close();
  });

  it("verlangt Laufordner und Key-Datei", async () => {
    expect(await runSettleOpen([], quiet)).toBe(64);
    expect(await runSettleOpen(["--run", dir, "--key-file", join(dir, ".env-test")], quiet)).toBe(64);
  });
});
