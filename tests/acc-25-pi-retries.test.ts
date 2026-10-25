// Abnahmetest 25: Pi-interne Retries und Kompaktierung erscheinen als eigene Kostenbuchzeilen
// und zählen gegen das Requestlimit. Simulierter OpenRouter, kein Docker.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPiTrialSession, type PiTrialSession } from "../src/pi/trial-session.ts";
import { FakeExecutor } from "./fakes/fake-executor.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";

let h: Harness;
let pi: PiTrialSession | undefined;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await pi?.dispose();
  pi = undefined;
  await h.cleanup();
});

const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
const ERR_503 = { kind: "error" as const, status: 503, body: { error: { message: "Service Unavailable", code: 503 } } };

async function startPi(token: string, maxRetries: number) {
  pi = await createPiTrialSession({
    proxyBaseUrl: h.proxyUrl,
    token,
    trialMaxOutputTokens: 16_000,
    executor: new FakeExecutor(),
    systemPrompt: "x",
    thinkingLevel: "off",
    // Kein eigener maxTokens-Wert: Standardanteil PI_MAX_TOKENS_SHARE des Trialrahmens (16 000 → 4000).
    // Damit bleibt nach einem offenen 5xx-Request Outputrahmen für den Retry (SPEC, offener Punkt 6, Variante a).
    model: { reasoning: false },
    retry: { maxRetries, baseDelayMs: 5 },
  });
  return pi.session;
}

describe("Abnahmetest 25: Pi-Retries im Kostenbuch", () => {
  it("bucht den fehlgeschlagenen Versuch und den Retry als zwei eigene Zeilen", async () => {
    const token = h.addTrial({ trial_id: "t-retry" });
    h.fake.enqueue(ERR_503, { kind: "stream", id: "gen-ok", usage: usage(50, 5), content: ["ok"] });
    const session = await startPi(token, 1);
    await session.prompt("Hallo");

    expect(session.getLastAssistantText()).toBe("ok");
    expect(h.fake.completionCount).toBe(2);
    const rows = h.ledger.listRequests(h.experimentId);
    expect(rows).toHaveLength(2);
    // Versuch 1: Provider antwortete 503 ohne Usage → bleibt reserviert (pending), nicht null
    expect(rows[0]).toMatchObject({ trial_id: "t-retry", status: "pending" });
    expect(rows[0]!.error).toContain("503");
    expect(rows[1]).toMatchObject({ trial_id: "t-retry", status: "settled", generation_id: "gen-ok" });
  });

  it("zählt Retries gegen das Requestlimit: der Retry über dem Limit erreicht den Provider nicht", async () => {
    const token = h.addTrial({ trial_id: "t-limit", max_requests: 1 });
    h.fake.enqueue(ERR_503, { kind: "stream", id: "gen-nie", usage: usage(50, 5) });
    const session = await startPi(token, 1);
    await session.prompt("Hallo");

    expect(h.fake.completionCount).toBe(1); // nur der erste Versuch kam beim Provider an
    expect(h.ledger.listRequests(h.experimentId)).toHaveLength(1); // abgelehnte Requests erzeugen keine Zeile
    // Pi sah die Ablehnung des Proxys wegen des Requestlimits, nicht eine andere Grenze
    expect(JSON.stringify(session.messages.at(-1))).toContain("request_limit");
  });

  it("wiederholt einen kontrollierten Stopp des Proxys nicht (SPEC, Punkt 11)", async () => {
    const token = h.addTrial({ trial_id: "t-stop", max_requests: 1 });
    h.fake.enqueue({ kind: "stream", id: "gen-1", usage: usage(50, 5), content: ["eins"] });
    const session = await startPi(token, 1);
    const retries: unknown[] = [];
    session.subscribe((e: { type: string }) => {
      if (e.type === "auto_retry_start") retries.push(e);
    });
    await session.prompt("Erste Frage");
    await session.prompt("Zweite Frage"); // Requestlimit erreicht: Proxy antwortet 403

    expect(retries).toHaveLength(0);
    expect(h.fake.completionCount).toBe(1);
    const last = JSON.stringify(session.messages.at(-1));
    expect(last).toContain("403");
    expect(last).toContain("request_limit");
  });

  it("macht ohne Session-Retry genau einen Request: keine unsichtbaren HTTP-Wiederholungen in pi-ai", async () => {
    const token = h.addTrial();
    h.fake.enqueue(ERR_503, ERR_503, ERR_503);
    const session = await startPi(token, 0);
    await session.prompt("Hallo");
    expect(h.fake.completionCount).toBe(1);
    expect(h.ledger.listRequests(h.experimentId)).toHaveLength(1);
  });
});

describe("Abnahmetest 25: Kompaktierung im Kostenbuch", () => {
  it("bucht einen Kompaktierungsaufruf als eigene Zeile desselben Trials", async () => {
    // Großer Inputrahmen: der lange Verlauf wird zweimal gesendet (zweite Frage, Zusammenfassung)
    const token = h.addTrial({ trial_id: "t-compact", max_input_tokens: 1_000_000 });
    // Pi kompaktiert erst ab einem Verlauf über keepRecentTokens (Standard 20 000); daher eine lange erste Antwort
    const longAnswer = Array.from({ length: 6000 }, (_, i) => `Abschnitt ${i} enthält Text.`).join(" ");
    h.fake.enqueue(
      { kind: "stream", id: "gen-turn-1", usage: usage(80, 500), content: [longAnswer] },
      { kind: "stream", id: "gen-turn-2", usage: usage(500, 5), content: ["kurz"] },
      // Pi fasst je nach Schnittpunkt Verlauf und angefangenen Turn getrennt zusammen: bis zu zwei Aufrufe
      { kind: "stream", id: "gen-summary-1", usage: usage(500, 40), content: ["Zusammenfassung"] },
      { kind: "stream", id: "gen-summary-2", usage: usage(500, 40), content: ["Zusammenfassung Turn"] },
    );
    const session = await startPi(token, 0);
    await session.prompt("Erste Frage");
    await session.prompt("Zweite Frage");
    // Automatische Kompaktierung ist abgeschaltet; hier ausdrücklich ausgelöst, um den Abrechnungsweg zu prüfen
    await session.compact();

    const rows = h.ledger.listRequests(h.experimentId);
    const summaryRows = rows.slice(2);
    expect(summaryRows.length).toBeGreaterThanOrEqual(1);
    // Jeder Kompaktierungsaufruf, der den Provider erreichte, ist genau eine gebuchte Zeile desselben Trials
    expect(rows).toHaveLength(h.fake.completionCount);
    for (const r of summaryRows) expect(r).toMatchObject({ trial_id: "t-compact", status: "settled" });
    expect(summaryRows.map((r) => r.generation_id)).toEqual(["gen-summary-1", "gen-summary-2"].slice(0, summaryRows.length));
  });
});
