// Abnahmetest 51 (Konzept 1.7, 4.1 A1 „Stufe ohne Inhalt“, 7.2 „Höchstwert je Antwort“), Runner-Teil:
// Der Proxy hält je Antwort fest, wie sie endete und ob sie Inhalt trug. Daraus benennt der n8n-Adapter den Grund,
// wenn der Workflow der Suite an einer Stufe abbricht. Dass abgeschnittener Text die nächste Stufe nicht erreicht,
// leistet der Workflow der Suite; das prüft die Suite mit echtem n8n.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMPTY_STAGE_REASON, isTaskLimit } from "../src/controller/limit-stop.ts";
import { stageStop } from "../src/n8n/adapter.ts";
import { hasText, STAGE_HEADER } from "../src/proxy/server.ts";
import { createHarness, type Harness, MSG } from "./fakes/harness.ts";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
const bit = (v: number | null) => (v === null ? null : v === 1);
/** Letzte Antwort, wie der Controller sie dem Adapter reicht. */
function last(trialId: string) {
  const r = h.ledger.lastResponse(trialId);
  return r ? { stage_id: r.stage_id, finish_reason: r.finish_reason, has_content: bit(r.response_has_content), has_tool_call: bit(r.response_has_tool_call), settled: r.status === "settled" } : null;
}

describe("Antwortmerkmale im Kostenbuch", () => {
  it("JSON-Antwort: Antwortende, Inhalt und Stufe; der Text selbst wird nicht gespeichert", async () => {
    const token = h.addTrial({ trial_id: "t-a1", task_id: "A1" });
    h.fake.enqueue(
      { kind: "json", id: "g-1", usage: usage(20, 50), content: "Auswertung der Quellen" },
      { kind: "json", id: "g-2", usage: usage(20, 1000), content: "Der Text bricht mitten im Sa", finishReason: "length" },
    );
    await h.chat(token, { ...MSG, max_tokens: 1000 }, { [STAGE_HEADER]: "s1-auswertung" });
    await h.chat(token, { ...MSG, max_tokens: 1000 }, { [STAGE_HEADER]: "s2-gliederung" });

    const rows = h.ledger.listRequests(h.experimentId);
    expect(rows.map((r) => [r.stage_id, r.finish_reason, r.response_has_content, r.response_has_tool_call])).toEqual([
      ["s1-auswertung", "stop", 1, 0],
      ["s2-gliederung", "length", 1, 0],
    ]);
    expect(JSON.stringify(rows)).not.toContain("Auswertung der Quellen");
    expect(last("t-a1")).toEqual({ stage_id: "s2-gliederung", finish_reason: "length", has_content: true, has_tool_call: false, settled: true });
  });

  it("leere Antwort und Antwort nur aus Leerraum gelten als ohne Inhalt", async () => {
    const token = h.addTrial({ trial_id: "t-leer", task_id: "A1" });
    h.fake.enqueue({ kind: "json", id: "g-1", usage: usage(20, 1000), content: "", finishReason: "length" }, { kind: "json", id: "g-2", usage: usage(20, 3), content: " \n" });
    await h.chat(token, { ...MSG, max_tokens: 1000 }, { [STAGE_HEADER]: "s1" });
    await h.chat(token, { ...MSG, max_tokens: 1000 }, { [STAGE_HEADER]: "s2" });
    expect(h.ledger.listRequests(h.experimentId).map((r) => [r.finish_reason, r.response_has_content])).toEqual([["length", 0], ["stop", 0]]);
  });

  it("Stream: Antwortende, Text und Werkzeugaufruf werden mitgelesen", async () => {
    const token = h.addTrial({ trial_id: "t-stream" });
    h.fake.enqueue(
      { kind: "stream", id: "g-1", usage: usage(20, 5), toolCalls: [{ id: "c1", name: "bash", arguments: "{}" }] },
      { kind: "stream", id: "g-2", usage: usage(20, 5), content: ["Hal", "lo"] },
      { kind: "stream", id: "g-3", usage: usage(20, 1000), content: [], finishReason: "length" },
    );
    for (let i = 0; i < 3; i++) await (await h.chat(token, { ...MSG, max_tokens: 1000, stream: true })).text();
    expect(h.ledger.listRequests(h.experimentId).map((r) => [r.finish_reason, r.response_has_content, r.response_has_tool_call])).toEqual([
      ["tool_calls", 0, 1],
      ["stop", 1, 0],
      ["length", 0, 0],
    ]);
  });

  it("Fehlerantwort ohne Auswertung: Merkmale bleiben leer", async () => {
    const token = h.addTrial({ trial_id: "t-err" });
    h.fake.enqueue({ kind: "error", status: 503, body: { error: { message: "Service Unavailable" } } });
    await h.chat(token, { ...MSG, max_tokens: 1000 });
    expect(last("t-err")).toEqual({ stage_id: null, finish_reason: null, has_content: null, has_tool_call: null, settled: false });
    expect(last("gibt-es-nicht")).toBeNull();
  });

  it("hasText: Zeichenkette, Teileliste, leer", () => {
    expect(hasText("x")).toBe(true);
    expect(hasText("  \n")).toBe(false);
    expect(hasText(null)).toBe(false);
    expect(hasText([{ type: "text", text: " " }, { type: "text", text: "a" }])).toBe(true);
    expect(hasText([{ type: "text", text: "" }])).toBe(false);
  });
});

describe("Abnahmetest 51: benannter Grund für eine Stufe ohne verwertbaren Inhalt", () => {
  const base = { stage_id: "s3-entwurf", finish_reason: "stop", has_content: true, has_tool_call: false, settled: true };

  it("Ende am Höchstwert je Antwort, auch mit Teiltext: Aufgabenlimit mit Stufe", () => {
    const s = stageStop({ ...base, finish_reason: "length" })!;
    expect(s).toEqual({ stage_id: "s3-entwurf", cause: "length", text: `${EMPTY_STAGE_REASON}: Stufe s3-entwurf endete am Höchstwert je Antwort` });
    // Wird nach Konzept 6.3 bewertet und bleibt „Limit erreicht“
    expect(isTaskLimit(s.text)).toBe(true);
    expect(stageStop({ ...base, finish_reason: "length", has_content: false })!.cause).toBe("length");
  });

  it("leere Antwort ohne Ende am Höchstwert: benannt, aber kein Limit", () => {
    const s = stageStop({ ...base, has_content: false })!;
    expect(s).toEqual({ stage_id: "s3-entwurf", cause: "empty", text: `${EMPTY_STAGE_REASON}: Stufe s3-entwurf lieferte eine leere Antwort` });
  });

  it("anderer Workflowfehler: kein Grund aus der Antwort ableitbar", () => {
    expect(stageStop(base)).toBeNull();
    expect(stageStop(null)).toBeNull();
    // Offener Request (z. B. 5xx): keine Aussage über den Inhalt
    expect(stageStop({ ...base, finish_reason: null, has_content: null, has_tool_call: null, settled: false })).toBeNull();
    expect(stageStop({ ...base, stage_id: null, finish_reason: "length" })!.text).toContain("Stufe unbekannt");
  });
});
