// Zeitlimit im DockerGraderRunner ohne Docker: Entfernen wird abgewartet und geprüft, ein hängender docker-Client
// wird nach dem Entfernen beendet. Hintergrund: B.3-Zeitlimit-Test unter OrbStack zeitweise rot (Container noch gelistet).
import { describe, expect, it } from "vitest";
import { DockerGraderRunner } from "../src/grading/docker-runner.ts";
import type { DockerCallOptions, DockerResult } from "../src/sandbox/docker.ts";

const ok = (stdout = ""): DockerResult => ({ code: 0, stdout: Buffer.from(stdout), stderr: "" });
const spec = { entrypoint: "graders/haengt.ts", taskId: "A6", suiteDir: "/s", artifactsDir: "/a", outDir: "/o", timeoutMs: 50 };

describe("DockerGraderRunner: Zeitlimit", () => {
  it("wartet das laufende Entfernen ab und prüft, bis der Container nicht mehr gelistet ist", async () => {
    const log: string[] = [];
    let release: (() => void) | undefined;
    let removing = false;
    let listed = 2; // Docker listet den Container noch zweimal (Entfernung läuft)
    const fn = async (args: string[], _o: DockerCallOptions = {}): Promise<DockerResult> => {
      log.push(args[0]!);
      if (args[0] === "run") return new Promise((r) => (release = () => r({ code: 137, stdout: Buffer.alloc(0), stderr: "" })));
      if (args[0] === "rm") {
        if (removing) return { code: 1, stdout: Buffer.alloc(0), stderr: "removal of container is already in progress" };
        removing = true;
        await new Promise((r) => setTimeout(r, 30));
        release?.();
        await new Promise((r) => setTimeout(r, 30));
        removing = false;
        return ok();
      }
      if (args[0] === "ps") return ok(listed-- > 0 ? "abc123\n" : "");
      return ok();
    };
    const res = await new DockerGraderRunner({ dockerFn: fn, timing: { detachMs: 1000, removeTimeoutMs: 5000 } }).run(spec);
    expect(res).toMatchObject({ code: null, timedOut: true });
    expect(log.filter((x) => x === "ps")).toHaveLength(3);
    expect(log.at(-1)).toBe("ps");
  });

  it("beendet einen docker-Client, der nach dem Entfernen weiter hängt", async () => {
    let aborted = false;
    const fn = async (args: string[], o: DockerCallOptions = {}): Promise<DockerResult> => {
      if (args[0] === "run") {
        return new Promise((_r, reject) => o.signal?.addEventListener("abort", () => ((aborted = true), reject(new Error("abgebrochen")))));
      }
      return ok();
    };
    const t0 = Date.now();
    const res = await new DockerGraderRunner({ dockerFn: fn, timing: { detachMs: 100, removeTimeoutMs: 1000 } }).run(spec);
    expect(res).toMatchObject({ code: null, timedOut: true });
    expect(aborted).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("ohne Zeitlimit: kein Abbruch, Container wird entfernt", async () => {
    const log: string[] = [];
    const fn = async (args: string[]): Promise<DockerResult> => (log.push(args[0]!), args[0] === "run" ? { code: 0, stdout: Buffer.alloc(0), stderr: "" } : ok());
    const res = await new DockerGraderRunner({ dockerFn: fn }).run({ ...spec, timeoutMs: 10_000 });
    expect(res).toMatchObject({ code: 0, timedOut: false });
    expect(log).toEqual(["run", "rm", "ps"]);
  });
});
