// Vorbereitung des Suite-Workflows für n8n (A1-Vertrag): Platzhalter, Webhook, ID. Ohne Docker.
import { describe, expect, it } from "vitest";
import { PROXY_PLACEHOLDER, prepareWorkflow, WORKFLOW_ID } from "../src/n8n/adapter.ts";

const wf = (over: Record<string, unknown> = {}, url = `${PROXY_PLACEHOLDER}/chat/completions`) =>
  JSON.stringify({
    name: "Test",
    nodes: [
      { type: "n8n-nodes-base.webhook", parameters: { path: "t01-test", httpMethod: "POST", responseMode: "lastNode", ...over } },
      { type: "n8n-nodes-base.httpRequest", parameters: { url } },
    ],
    connections: {},
  });

describe("prepareWorkflow", () => {
  it("ersetzt den Platzhalter, liest den Webhook-Pfad und setzt die Workflow-ID", () => {
    const r = prepareWorkflow(wf(), "http://proxy:8080/v1");
    expect(r.webhookPath).toBe("t01-test");
    const parsed = JSON.parse(r.json);
    expect(parsed.id).toBe(WORKFLOW_ID);
    expect(parsed.nodes[1].parameters.url).toBe("http://proxy:8080/v1/chat/completions");
    expect(r.json).not.toContain(PROXY_PLACEHOLDER);
  });

  it("bricht ab, wenn der Platzhalter fehlt", () => {
    expect(() => prepareWorkflow(wf({}, "https://openrouter.ai/api/v1/chat/completions"), "http://proxy:8080/v1")).toThrow(/fehlt/);
  });

  it("bricht ab, wenn der Ersatzwert den Platzhalter wieder enthält", () => {
    expect(() => prepareWorkflow(wf(), PROXY_PLACEHOLDER)).toThrow(/noch vorhanden/);
  });

  it("verlangt genau einen Webhook im Modus lastNode", () => {
    expect(() => prepareWorkflow(wf({ responseMode: "onReceived" }), "http://proxy:8080/v1")).toThrow(/lastNode/);
    const two = JSON.parse(wf());
    two.nodes.push(two.nodes[0]);
    expect(() => prepareWorkflow(JSON.stringify(two), "http://proxy:8080/v1")).toThrow(/genau ein Webhook/);
  });
});

describe("Suite-Vertrag: workflow bei runtime n8n", () => {
  it("verlangt workflow für n8n-Aufgaben und akzeptiert ihn mit Prüfsumme", async () => {
    const { SuiteManifest } = await import("../contracts/suite-manifest.ts");
    const { readFile } = await import("node:fs/promises");
    const base = JSON.parse(await readFile(new URL("./fixtures/suite-mini/manifest.json", import.meta.url), "utf8"));
    const a1 = { ...base.tasks[0], task_id: "A1", runtime: "n8n" };
    expect(SuiteManifest.safeParse({ ...base, tasks: [a1] }).success).toBe(false);
    const withWf = { ...a1, workflow: { path: "workflows/a1.json", sha256: "0".repeat(64) } };
    expect(SuiteManifest.safeParse({ ...base, tasks: [withWf] }).success).toBe(true);
  });
});
