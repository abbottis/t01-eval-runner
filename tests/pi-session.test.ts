// Pi-SDK über den lokalen Proxy gegen den simulierten OpenRouter. Tools laufen über einen Fake-Arbeitsbereich.
// Kein Docker nötig; Teil der CI. Container-Ausführung: tests/acc-24-…mac.test.ts und tests/acc-36-…mac.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPiTrialSession, PI_TOOLS, type PiTrialSession, piMaxTokensPerRequest } from "../src/pi/trial-session.ts";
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

describe("Pi über den Proxy", () => {
  it("führt einen Toolzyklus aus: Tool im Arbeitsbereich, beide Modellaufrufe über den Proxy gebucht", async () => {
    const token = h.addTrial({ trial_id: "t-pi" });
    const ex = new FakeExecutor((cmd) => (cmd === "cat daten.txt" ? { output: "42\n", exitCode: 0 } : { output: "?", exitCode: 1 }));
    h.fake.enqueue(
      { kind: "stream", id: "gen-pi-1", usage: usage(300, 20), toolCalls: [{ id: "call_1", name: "bash", arguments: JSON.stringify({ command: "cat daten.txt" }) }] },
      { kind: "stream", id: "gen-pi-2", usage: usage(350, 10), content: ["Die Zahl ist 42."] },
    );
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: ex, systemPrompt: "Testsystemprompt T01", thinkingLevel: "off", model: { reasoning: false } });
    await pi.session.prompt("Lies daten.txt.");

    // Tool lief im Arbeitsbereich, mit /work als Verzeichnis
    expect(ex.calls).toContainEqual({ op: "exec", arg: "cat daten.txt", cwd: "/work" });
    expect(pi.session.getLastAssistantText()).toBe("Die Zahl ist 42.");

    // Beide Requests erreichten den Provider nur über den Proxy: echter Key, gebundenes Modell
    expect(h.fake.completionCount).toBe(2);
    for (const r of h.fake.requests) {
      expect(r.headers.authorization).toBe("Bearer sk-test-not-real");
      expect(r.body.model).toBe("author/model-a");
    }
    const first = h.fake.requests[0]!.body;
    // Eigener Systemprompt, keine Kontextdateien; nur die vier freigegebenen Tools
    expect(first.messages[0].content).toContain("Testsystemprompt T01");
    expect(first.tools.map((t: any) => t.function.name).sort()).toEqual([...PI_TOOLS].sort());
    // Das Toolergebnis ging im zweiten Request zurück an das Modell
    expect(JSON.stringify(h.fake.requests[1]!.body.messages)).toContain("42");

    const rows = h.ledger.listRequests(h.experimentId);
    expect(rows.map((r) => [r.trial_id, r.status, r.generation_id])).toEqual([
      ["t-pi", "settled", "gen-pi-1"],
      ["t-pi", "settled", "gen-pi-2"],
    ]);
  });

  it("schreibt und editiert Dateien nur über den Arbeitsbereich", async () => {
    const token = h.addTrial();
    const ex = new FakeExecutor();
    h.fake.enqueue(
      { kind: "stream", id: "g-w", usage: usage(100, 10), toolCalls: [{ id: "c1", name: "write", arguments: JSON.stringify({ path: "out/ergebnis.txt", content: "alt\n" }) }] },
      { kind: "stream", id: "g-e", usage: usage(100, 10), toolCalls: [{ id: "c2", name: "edit", arguments: JSON.stringify({ path: "out/ergebnis.txt", edits: [{ oldText: "alt", newText: "neu" }] }) }] },
      { kind: "stream", id: "g-f", usage: usage(100, 5), content: ["fertig"] },
    );
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: ex, systemPrompt: "x", thinkingLevel: "off", model: { reasoning: false } });
    await pi.session.prompt("Schreibe und ändere.");
    expect(ex.files.get("/work/out/ergebnis.txt")?.toString()).toBe("neu\n");
    expect(ex.calls.filter((c) => c.op === "writeFile").map((c) => c.arg)).toEqual(["/work/out/ergebnis.txt", "/work/out/ergebnis.txt"]);
  });

  it("ruft keine Tools außerhalb der Liste auf und kennt keine MCP-/Codemode-Tools", async () => {
    const token = h.addTrial();
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: new FakeExecutor(), systemPrompt: "x", thinkingLevel: "off" });
    expect(pi.session.getActiveToolNames().sort()).toEqual([...PI_TOOLS].sort());
  });
});

describe("Pi-Outputlimit je Request (SPEC, offener Punkt 6, Variante a)", () => {
  it("fragt standardmäßig ein Viertel des Trialrahmens an", async () => {
    const token = h.addTrial();
    h.fake.enqueue({ kind: "stream", id: "g-lim", usage: usage(50, 5), content: ["ok"] });
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: new FakeExecutor(), systemPrompt: "x", thinkingLevel: "off", model: { reasoning: false } });
    await pi.session.prompt("Hallo");
    expect(h.fake.requests[0]!.body.max_tokens).toBe(4000);
  });

  it("lehnt einen Wert ab, der den Trialrahmen erreicht, bevor ein Request entsteht", async () => {
    const token = h.addTrial();
    await expect(
      createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: new FakeExecutor(), systemPrompt: "x", model: { maxTokens: 16_000 } }),
    ).rejects.toThrow(/kleiner als der Outputrahmen/);
    expect(h.fake.completionCount).toBe(0);
    expect(piMaxTokensPerRequest(16_000, 15_999)).toBe(15_999);
    expect(() => piMaxTokensPerRequest(3, undefined)).toThrow(); // Anteil ergäbe 0
  });
});

