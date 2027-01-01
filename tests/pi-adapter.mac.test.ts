// Pi-Adapter (B.3) für runtime pi (A2) und pi_container (A6) mit echtem Container und simuliertem Provider.
// Braucht Docker (npm run test:mac).
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PI_IMAGES, PiAdapter } from "../src/pi/adapter.ts";
import { docker } from "../src/sandbox/docker.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";
import { trialContext, ZERO_SHA } from "./fakes/trial-context.ts";

const SUITE = resolve(import.meta.dirname, "fixtures/pi");
const A2 = { task_id: "A2", runtime: "pi" as const, briefing: { path: "briefings/a2.md", sha256: ZERO_SHA }, inputs: [{ path: "inputs/daten.csv", sha256: ZERO_SHA }] };
const A6 = {
  task_id: "A6",
  runtime: "pi_container" as const,
  area: "technical" as const,
  briefing: { path: "briefings/a6.md", sha256: ZERO_SHA },
  inputs: ["package.json", "sum.js", "sum.test.js"].map((f) => ({ path: `inputs/repo/${f}`, sha256: ZERO_SHA })),
};

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

const usage = (p: number, c: number) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
const call = (id: string, name: string, args: object) => ({ id, name, arguments: JSON.stringify(args) });
const toolResults = (i: number) => JSON.stringify(h.fake.requests[i]!.body.messages);

async function noTrialContainers(): Promise<boolean> {
  return (await docker(["ps", "-aq", "--filter", "label=t01.sandbox=1"])).stdout.toString().trim() === "";
}

describe("Pi-Adapter", () => {
  it("A2: Briefing als Auftrag, Rechnung mit Python im Container, Ergebnis im Arbeitsordner", async () => {
    const { ctx, workDir } = await trialContext(h, { trialId: "t-a2", suiteDir: SUITE, task: A2 });
    h.fake.enqueue(
      { kind: "stream", id: "g1", usage: usage(300, 20), toolCalls: [call("c1", "bash", { command: "python3 -c \"import csv;print(sum(float(r['umsatz']) for r in csv.DictReader(open('inputs/daten.csv'))))\" > ergebnis.txt && cat ergebnis.txt" })] },
      { kind: "stream", id: "g2", usage: usage(350, 5), content: ["Summe geschrieben."] },
    );
    const outcome = await new PiAdapter({ image: PI_IMAGES.pi }).run(ctx);

    expect(outcome).toEqual({ kind: "completed" });
    expect((await readFile(join(workDir, "ergebnis.txt"), "utf8")).trim()).toBe("60.0");
    // Briefing aus der Suite war der Auftrag; Höchstwert je Request aus dem Kontext
    expect(toolResults(0)).toContain("Spalte umsatz");
    expect(h.fake.requests[0]!.body.max_tokens).toBe(2000);
    // v0.4.0 (Abnahmetest 46): Limits im Rahmenprompt, Stand am Werkzeugergebnis und im Protokoll
    const system = JSON.stringify(h.fake.requests[0]!.body.messages[0]);
    expect(system).toContain("Modellaufrufe: höchstens 6.");
    expect(system).toContain("je Antwort höchstens 2000.");
    expect(system).toContain("Bearbeitungszeit: höchstens 5 Minuten.");
    expect(toolResults(1)).toMatch(/60\.0[^"]*Rahmen: Request 1 von 6, Input 1 %, Output 0 %, Zeit 0:\d\d von 5:00/);
    expect(h.ledger.listRequests(h.experimentId).map((r) => [r.trial_id, r.status])).toEqual([["t-a2", "settled"], ["t-a2", "settled"]]);
    const run = JSON.parse(await readFile(join(dirname(workDir), "pi", "run.json"), "utf8"));
    expect(run).toMatchObject({ runtime: "pi", tool_calls: ["bash"], stop_reason: "stop" });
    expect(run.limit_notes).toHaveLength(1);
    expect(run.limit_notes[0]).toMatchObject({ tool_call_id: "c1", tool: "bash" });
    expect(JSON.stringify(run)).not.toContain(ctx.token);
    expect(await noTrialContainers()).toBe(true);
  });

  it("A6: Bugfix im Starter-Repo, Tests mit Node im Container", async () => {
    const { ctx, workDir } = await trialContext(h, { trialId: "t-a6", suiteDir: SUITE, task: A6 });
    h.fake.enqueue(
      { kind: "stream", id: "g1", usage: usage(300, 20), toolCalls: [call("c1", "edit", { path: "inputs/repo/sum.js", edits: [{ oldText: "a - b", newText: "a + b" }] })] },
      { kind: "stream", id: "g2", usage: usage(350, 10), toolCalls: [call("c2", "bash", { command: "cd inputs/repo && node --test" })] },
      { kind: "stream", id: "g3", usage: usage(400, 5), content: ["Behoben."] },
    );
    const outcome = await new PiAdapter({ image: PI_IMAGES.pi_container }).run(ctx);

    expect(outcome).toEqual({ kind: "completed" });
    expect(await readFile(join(workDir, "inputs/repo/sum.js"), "utf8")).toContain("a + b");
    expect(toolResults(2)).toMatch(/pass 1/);
    expect(h.fake.completionCount).toBe(3);
  });

  it("Proxy-Stopp (403) wird zu limit_stopped mit Code", async () => {
    const { ctx } = await trialContext(h, { trialId: "t-limit", suiteDir: SUITE, task: A2, maxRequests: 1 });
    h.fake.enqueue({ kind: "stream", id: "g1", usage: usage(300, 20), toolCalls: [call("c1", "bash", { command: "ls" })] });
    const outcome = await new PiAdapter({ image: PI_IMAGES.pi }).run(ctx);
    expect(outcome).toEqual({ kind: "limit_stopped", reason: "request_limit" });
    expect(h.fake.completionCount).toBe(1);
  });

  it("Deadline bricht einen hängenden Befehl ab und baut den Container ab", async () => {
    const { ctx, abort } = await trialContext(h, { trialId: "t-wait", suiteDir: SUITE, task: A2 });
    h.fake.enqueue({ kind: "stream", id: "g1", usage: usage(300, 20), toolCalls: [call("c1", "bash", { command: "sleep 120" })] });
    setTimeout(() => abort.abort(new Error("Trial-Deadline erreicht")), 8_000);
    const t0 = Date.now();
    const outcome = await new PiAdapter({ image: PI_IMAGES.pi }).run(ctx);
    expect(outcome).toEqual({ kind: "limit_stopped", reason: "Bearbeitungszeit abgelaufen" });
    expect(Date.now() - t0).toBeLessThan(40_000);
    expect(await noTrialContainers()).toBe(true);
  });

  it("fehlende Suite-Datei wird zu infra_error, ohne Modellaufruf", async () => {
    const { ctx } = await trialContext(h, { trialId: "t-infra", suiteDir: SUITE, task: { ...A2, briefing: { path: "briefings/fehlt.md", sha256: ZERO_SHA } } });
    const outcome = await new PiAdapter({ image: PI_IMAGES.pi }).run(ctx);
    expect(outcome.kind).toBe("infra_error");
    expect(h.fake.completionCount).toBe(0);
  });

  it.each([["pi", PI_IMAGES.pi], ["pi_container", PI_IMAGES.pi_container]])("kein Netz außer Proxy im %s-Container", async (runtime, image) => {
    const { ctx } = await trialContext(h, { trialId: `t-net-${runtime}`, suiteDir: SUITE, task: { ...A2, runtime: runtime as "pi" } });
    const probe = "wget -q -T 5 -O- https://openrouter.ai/api/v1/models >/dev/null 2>&1; echo direkt=$?; echo proxy404=$(wget -S -T 5 -O- http://proxy:8080/v1/models 2>&1 | grep -c '404')";
    h.fake.enqueue(
      { kind: "stream", id: "g1", usage: usage(300, 20), toolCalls: [call("c1", "bash", { command: probe })] },
      { kind: "stream", id: "g2", usage: usage(350, 5), content: ["ok"] },
    );
    expect(await new PiAdapter({ image }).run(ctx)).toEqual({ kind: "completed" });
    const out = toolResults(1);
    expect(out).not.toContain("direkt=0");
    // Der Proxy antwortet auf /models mit 404: erreichbar, aber kein Modellendpunkt
    expect(out).toMatch(/proxy404=[1-9]/);
    expect(h.fake.completionCount).toBe(2);
  });
});
