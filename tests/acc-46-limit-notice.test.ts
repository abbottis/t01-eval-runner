// Abnahmetest 46 (Konzept 1.7, 7.2): Der Rahmenprompt nennt die Limits des Versuchs aus dem Manifest. Jedes
// Werkzeugergebnis endet mit dem laufenden Stand; seine Werte stimmen mit dem Kostenbuch überein.
// Pi-SDK über den lokalen Proxy gegen den simulierten OpenRouter, Fake-Arbeitsbereich, kein Docker.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { piSystemPrompt } from "../src/pi/adapter.ts";
import { formatLimitStatus, LIMIT_STATUS_PREFIX, limitPromptLines, type TrialLimitStatus } from "../src/pi/limit-notice.ts";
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
const LIMITS = { max_minutes: 7, max_requests: 15, max_input_tokens: 150_000, max_output_tokens: 40_000 };

/** Inhalt der Werkzeugergebnisse eines gesendeten Requests, in Reihenfolge, je Ergebnis ein Text. */
function toolResults(body: any): string[] {
  return (body.messages as any[])
    .filter((m) => m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : (m.content as any[]).map((p) => p.text ?? "").join("\n")));
}

describe("Abnahmetest 46: Limits im Rahmenprompt", () => {
  it("nennt Requests, Inputtokens, Outputtokens, Höchstwert je Antwort und Bearbeitungszeit aus dem Manifest", () => {
    const lines = limitPromptLines({ limits: LIMITS }, 10_000);
    const text = lines.join("\n");
    expect(text).toContain("Modellaufrufe: höchstens 15.");
    expect(text).toContain("Inputtokens: höchstens 150000, summiert über alle Aufrufe.");
    expect(text).toContain("Outputtokens: höchstens 40000");
    expect(text).toContain("je Antwort höchstens 10000.");
    expect(text).toContain("Bearbeitungszeit: höchstens 7 Minuten.");
    expect(text).toContain(`„${LIMIT_STATUS_PREFIX}“`);
    expect(text).not.toContain("Bauzeit");
    // Der Rahmenprompt trägt die Zeilen nach Arbeitsumgebung und Werkzeugen
    const prompt = piSystemPrompt(["read", "bash"], lines);
    expect(prompt.split("\n").slice(2)).toEqual(lines);
  });

  it("nennt bei A7 zusätzlich Bauzeit und Zahl der Validierungen", () => {
    const build = { build_minutes: 6, run_minutes: 4, validator_max_calls: 5 } as any;
    const text = limitPromptLines({ limits: { ...LIMITS, max_minutes: 10 }, n8n_build: build }, 10_000).join("\n");
    expect(text).toContain("Bearbeitungszeit: höchstens 10 Minuten, davon höchstens 6 Minuten Bauzeit");
    expect(text).toContain("Validierungen: höchstens 5 Aufrufe");
  });

  it("ist für alle Profile wortgleich: hängt nur von Manifestwerten ab", () => {
    expect(limitPromptLines({ limits: LIMITS }, 10_000)).toEqual(limitPromptLines({ limits: { ...LIMITS } }, 10_000));
    expect(limitPromptLines({ limits: { ...LIMITS, max_minutes: 7.5 } }, 10_000).join("\n")).toContain("höchstens 7,5 Minuten.");
  });
});

describe("Abnahmetest 46: Standzeile", () => {
  it("formatiert Requests, Anteile und Zeit", () => {
    const s: TrialLimitStatus = {
      requests: { used: 5, max: 15 },
      input_tokens: { used: 91_500, max: 150_000 },
      output_tokens: { used: 16_100, max: 40_000 },
      time: { elapsed_ms: 190_400, total_ms: 420_000 },
    };
    expect(formatLimitStatus(s)).toBe("Rahmen: Request 5 von 15, Input 61 %, Output 40 %, Zeit 3:10 von 7:00");
    expect(formatLimitStatus({ ...s, time: { elapsed_ms: 61_000, total_ms: 360_000, label: "Bauzeit" }, extra: ["Validierung 2 von 5"] })).toBe(
      "Rahmen: Request 5 von 15, Input 61 %, Output 40 %, Bauzeit 1:01 von 6:00, Validierung 2 von 5",
    );
  });

  it("steht am Ende jedes Werkzeugergebnisses, mit den Werten des Kostenbuchs, und bleibt im Verlauf unverändert", async () => {
    const token = h.addTrial({ trial_id: "t-note", max_requests: 6, max_input_tokens: 40_000, max_output_tokens: 16_000 });
    const ex = new FakeExecutor((cmd) => ({ output: cmd === "cat a.txt" ? "eins\n" : "zwei\n", exitCode: 0 }));
    h.fake.enqueue(
      { kind: "stream", id: "g-1", usage: usage(400, 160), toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: "cat a.txt" }) }] },
      { kind: "stream", id: "g-2", usage: usage(500, 320), toolCalls: [{ id: "call_2", name: "bash", arguments: JSON.stringify({ command: "cat b.txt" }) }] },
      { kind: "stream", id: "g-3", usage: usage(600, 10), content: ["fertig"] },
    );
    // Stand aus dem Kostenbuch wie im Controller; die Zeit ist hier fest, damit der Text prüfbar ist
    const fromLedger = () => {
      const s = h.ledger.trialLimitState("t-note")!;
      return formatLimitStatus({ requests: s.requests, input_tokens: s.input_tokens, output_tokens: s.output_tokens, time: { elapsed_ms: 65_000, total_ms: 300_000 } });
    };
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: ex, systemPrompt: "x", thinkingLevel: "off", model: { reasoning: false }, toolResultNote: fromLedger });
    await pi.session.prompt("Lies beide Dateien.");

    expect(h.fake.completionCount).toBe(3);
    // Request 2 trägt das erste Werkzeugergebnis: ein Request gebucht, 400 von 40 000 Input, 160 von 16 000 Output
    const second = toolResults(h.fake.requests[1]!.body);
    expect(second).toHaveLength(1);
    expect(second[0]).toMatch(/^eins\n/);
    expect(second[0]!.endsWith("Rahmen: Request 1 von 6, Input 1 %, Output 1 %, Zeit 1:05 von 5:00")).toBe(true);
    // Request 3: erstes Ergebnis bytegleich wie zuvor, zweites mit dem neuen Stand (900 Input, 480 Output)
    const third = toolResults(h.fake.requests[2]!.body);
    expect(third).toHaveLength(2);
    expect(third[0]).toBe(second[0]);
    expect(third[1]!.endsWith("Rahmen: Request 2 von 6, Input 2 %, Output 3 %, Zeit 1:05 von 5:00")).toBe(true);

    // Dieselben Werte stehen im Kostenbuch
    const rows = h.ledger.listRequests(h.experimentId).filter((r) => r.trial_id === "t-note");
    expect(rows.slice(0, 2).reduce((a, r) => a + r.input_tokens!, 0)).toBe(900);
    expect(rows.slice(0, 2).reduce((a, r) => a + r.output_tokens!, 0)).toBe(480);
    expect(h.ledger.trialLimitState("t-note")).toMatchObject({ requests: { used: 3, max: 6 }, input_tokens: { used: 1500, max: 40_000 }, output_tokens: { used: 490, max: 16_000 } });
    // Protokoll für pi/run.json: je Werkzeugaufruf genau eine Zeile
    expect(pi.toolResultNotes.map((n) => [n.tool_call_id, n.tool, n.note?.slice(0, 24)])).toEqual([
      ["call_1", "bash", "Rahmen: Request 1 von 6,"],
      ["call_2", "bash", "Rahmen: Request 2 von 6,"],
    ]);
  });

  it("steht auch an Ergebnissen, die Pi ohne Werkzeuglauf erzeugt (abgeschnittener Werkzeugaufruf)", async () => {
    const token = h.addTrial({ trial_id: "t-cut" });
    const ex = new FakeExecutor();
    h.fake.enqueue(
      // Antwort endet am Höchstwert mitten im Werkzeugaufruf: Pi führt ihn nicht aus und meldet das als Ergebnis
      { kind: "stream", id: "g-1", usage: usage(300, 4000), toolCalls: [{ id: "call_1", name: "write", arguments: '{"path":"a.txt","content":"abgeschn' }], finishReason: "length" },
      { kind: "stream", id: "g-2", usage: usage(400, 10), content: ["ok"] },
    );
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: ex, systemPrompt: "x", thinkingLevel: "off", model: { reasoning: false }, toolResultNote: () => "Rahmen: Teststand" });
    await pi.session.prompt("Schreibe a.txt.");

    expect(ex.calls.filter((c) => c.op === "writeFile")).toHaveLength(0);
    const results = toolResults(h.fake.requests[1]!.body);
    expect(results).toHaveLength(1);
    expect(results[0]).toContain("output token limit");
    expect(results[0]!.endsWith("Rahmen: Teststand")).toBe(true);
  });

  it("hängt ohne Standgeber nichts an (Verhalten bis v0.3.5)", async () => {
    const token = h.addTrial();
    h.fake.enqueue(
      { kind: "stream", id: "g-1", usage: usage(300, 20), toolCalls: [{ id: "c1", name: "bash", arguments: JSON.stringify({ command: "true" }) }] },
      { kind: "stream", id: "g-2", usage: usage(350, 10), content: ["ok"] },
    );
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: new FakeExecutor(), systemPrompt: "x", thinkingLevel: "off", model: { reasoning: false } });
    await pi.session.prompt("Los.");
    expect(JSON.stringify(h.fake.requests[1]!.body.messages)).not.toContain(LIMIT_STATUS_PREFIX);
    expect(pi.toolResultNotes).toEqual([]);
  });
});
