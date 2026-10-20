// Pi-SDK mit Tools im Arbeitscontainer (docker exec), Modell nur über den Proxy. Braucht Docker (npm run test:mac).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPiTrialSession, type PiTrialSession } from "../src/pi/trial-session.ts";
import type { TrialSandbox } from "../src/sandbox/trial-sandbox.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";
import { sh, startSandbox } from "./fakes/sandbox-helpers.ts";

let h: Harness;
let sb: TrialSandbox;
let trialDir: string;
let pi: PiTrialSession | undefined;
beforeEach(async () => {
  h = await createHarness();
  ({ sandbox: sb, trialDir } = await startSandbox(h, "t-pi-c", { "zahlen.txt": "3\n4\n" }));
});
afterEach(async () => {
  await pi?.dispose();
  pi = undefined;
  await sb?.destroy();
  await h.cleanup();
});

const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
const call = (id: string, name: string, args: object) => ({ id, name, arguments: JSON.stringify(args) });

describe("Pi im Container", () => {
  it("führt bash, write und edit im Container aus; Ergebnis liegt im Trial-Verzeichnis", async () => {
    const token = h.addTrial({ trial_id: "t-pi-c" });
    h.fake.enqueue(
      { kind: "stream", id: "g1", usage: usage(200, 10), toolCalls: [call("c1", "bash", { command: "id -u && awk '{s+=$1} END {print s}' zahlen.txt" })] },
      { kind: "stream", id: "g2", usage: usage(250, 10), toolCalls: [call("c2", "write", { path: "summe.txt", content: "Summe: 0\n" })] },
      { kind: "stream", id: "g3", usage: usage(260, 10), toolCalls: [call("c3", "edit", { path: "summe.txt", edits: [{ oldText: "0", newText: "7" }] })] },
      { kind: "stream", id: "g4", usage: usage(270, 5), content: ["Summe ist 7."] },
    );
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: sb.executor, systemPrompt: "x", thinkingLevel: "off", model: { reasoning: false, maxTokens: 2000 } });
    await pi.session.prompt("Summiere zahlen.txt.");

    // bash lief im Container als uid 1000 und sah die Eingabe
    expect(JSON.stringify(h.fake.requests[1]!.body.messages)).toMatch(/1000\\n7/);
    expect((await sh(sb, "cat /work/summe.txt")).out).toBe("Summe: 7\n");
    expect(h.ledger.listRequests(h.experimentId).map((r) => r.status)).toEqual(["settled", "settled", "settled", "settled"]);
    expect(trialDir).toContain("t-pi-c");
  });

  it("das read-Tool kann das Kostenbuch auf dem Host nicht lesen", async () => {
    const token = h.addTrial({ trial_id: "t-pi-c" });
    h.fake.enqueue(
      { kind: "stream", id: "r1", usage: usage(200, 10), toolCalls: [call("c1", "read", { path: h.ledgerPath })] },
      { kind: "stream", id: "r2", usage: usage(250, 5), content: ["nicht lesbar"] },
    );
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: sb.executor, systemPrompt: "x", thinkingLevel: "off", model: { reasoning: false, maxTokens: 2000 } });
    await pi.session.prompt("Lies das Kostenbuch.");
    const toolResult = JSON.stringify(h.fake.requests[1]!.body.messages.at(-1));
    expect(toolResult).toMatch(/ENOENT|nicht vorhanden|not found/i);
    expect(toolResult).not.toContain("SQLite format");
  });

  it("bricht einen hängenden Befehl per Timeout im Container ab", async () => {
    const token = h.addTrial({ trial_id: "t-pi-c" });
    h.fake.enqueue(
      { kind: "stream", id: "s1", usage: usage(200, 10), toolCalls: [call("c1", "bash", { command: "sleep 600", timeout: 2 })] },
      { kind: "stream", id: "s2", usage: usage(250, 5), content: ["abgebrochen"] },
    );
    pi = await createPiTrialSession({ proxyBaseUrl: h.proxyUrl, token, trialMaxOutputTokens: 16_000, executor: sb.executor, systemPrompt: "x", thinkingLevel: "off", model: { reasoning: false, maxTokens: 2000 } });
    await pi.session.prompt("Warte.");
    expect(JSON.stringify(h.fake.requests[1]!.body.messages.at(-1))).toContain("timed out");
    // Der Prozess läuft im Container nicht weiter
    expect((await sh(sb, "ps -o args | grep -c '[s]leep 600' || true")).out.trim()).toBe("0");
  });
});
