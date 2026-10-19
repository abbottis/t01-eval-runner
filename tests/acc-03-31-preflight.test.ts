// Abnahmetest 3: zu teure Konfiguration vor jedem Kandidatenrequest abgelehnt.
// Abnahmetest 31 (Rechenteil): Restprognose = Screenkosten × 2 × 1,5.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { FxRate, RoutePrice, SuiteManifest } from "../contracts/index.ts";
import { parseProfile } from "../src/profile/load.ts";
import { forecastVerify, planScreen } from "../src/budget/preflight.ts";

const manifest = SuiteManifest.parse(JSON.parse(await readFile(new URL("./fixtures/suite-mini/manifest.json", import.meta.url), "utf8")));
const { profile } = parseProfile(await readFile(new URL("../config/candidate-example.yaml", import.meta.url), "utf8"));
const fx = FxRate.parse({ eur_per_usd: 0.9, source: "test", retrieved_at: "2026-10-19T08:00:00Z" });
const price = (input: number, output: number) =>
  RoutePrice.parse({ currency: "USD", unit: "per_million_tokens", input, output, source: "test", retrieved_at: "2026-10-19T08:00:00Z" });
const planned = { judge_eur: 1.0, setup_eur: 0.1 };

describe("Abnahmetest 3: Screen-Startregel", () => {
  it("lässt eine bezahlbare Route zu", () => {
    const plan = planScreen(manifest.tasks, price(3, 15), fx, profile.budget, planned);
    // A2: 40k × 3/M + 16k × 15/M = 0,36; A6: 120k × 3/M + 30k × 15/M = 0,81 → 1,17 USD
    expect(plan.candidate_worst_case_usd).toBeCloseTo(1.17, 10);
    expect(plan.ok).toBe(true);
  });

  it("lehnt eine zu teure Route ab und nennt den Grund", () => {
    const plan = planScreen(manifest.tasks, price(150, 750), fx, profile.budget, planned);
    expect(plan.ok).toBe(false);
    expect(plan.reasons.join()).toMatch(/Kandidaten-Hülle .* EUR > 6.50 EUR/);
  });

  it("startet ohne belastbaren Tarif oder Kurs nicht", () => {
    expect(planScreen(manifest.tasks, null, fx, profile.budget, planned).reasons).toContain("kein belastbarer Tarif für die Route");
    expect(planScreen(manifest.tasks, price(3, 15), null, profile.budget, planned).reasons).toContain("kein gespeicherter Wechselkurs");
  });

  it("lehnt zu hohe geplante Judgekosten ab", () => {
    const plan = planScreen(manifest.tasks, price(3, 15), fx, profile.budget, { judge_eur: 2, setup_eur: 0 });
    expect(plan.ok).toBe(false);
    expect(plan.reasons.join()).toMatch(/Judgekosten/);
  });
});

describe("Abnahmetest 31 (Rechenteil): Verify-Prognose", () => {
  it("Konzeptbeispiel: Screen 1 EUR → Rest 3 EUR, Kandidat gesamt 4 EUR", () => {
    const f = forecastVerify(1, profile.budget, { judge_eur: 0.5, setup_eur: 0.1 }, false);
    expect(f.c_remaining_plan_eur).toBe(3);
    expect(f.c_candidate_plan_total_eur).toBe(4);
    expect(f.ok).toBe(true);
  });

  it("stoppt, wenn die Kandidatenprognose das Teilbudget übersteigt", () => {
    // 2 EUR Screen → 2 + 6 = 8 EUR > 6,50 EUR
    const f = forecastVerify(2, profile.budget, { judge_eur: 0, setup_eur: 0 }, false);
    expect(f.ok).toBe(false);
  });

  it("stoppt bei offenen Abrechnungsdaten aus dem Screen", () => {
    expect(forecastVerify(0.5, profile.budget, { judge_eur: 0, setup_eur: 0 }, true).ok).toBe(false);
  });
});
