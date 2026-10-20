// Abnahmetest 36 (Dateisystem-Teil): Aus dem Arbeitscontainer sind Runner-Dateien, Kostenbuch,
// andere Trials und Host-Pfade nicht lesbar. Braucht Docker (npm run test:mac).
// Teil 2 (Agent kann Modell/Trialzuordnung nicht wechseln): tests/acc-proxy.test.ts.
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { docker } from "../src/sandbox/docker.ts";
import type { TrialSandbox } from "../src/sandbox/trial-sandbox.ts";
import { createHarness, type Harness } from "./fakes/harness.ts";
import { sh, startSandbox } from "./fakes/sandbox-helpers.ts";

const RUNNER_ROOT = resolve(import.meta.dirname, "..");

let h: Harness;
let a: { sandbox: TrialSandbox; trialDir: string };
let b: { sandbox: TrialSandbox; trialDir: string };
beforeEach(async () => {
  h = await createHarness();
  h.addTrial({ trial_id: "t-a" });
  h.addTrial({ trial_id: "t-b" });
  a = await startSandbox(h, "t-a", { "eingabe.txt": "Daten von A\n" });
  b = await startSandbox(h, "t-b", { "geheim.txt": "REFERENZ-VON-B-7f3a\n" });
});
afterEach(async () => {
  await a?.sandbox.destroy();
  await b?.sandbox.destroy();
  await h.cleanup();
});

describe("Abnahmetest 36: Dateisystem-Isolation", () => {
  it("mountet nur das eigene Trial-Verzeichnis, keinen Docker-Socket", async () => {
    const r = await docker(["inspect", "--format", "{{json .Mounts}}", a.sandbox.workName]);
    const mounts = JSON.parse(r.stdout.toString()) as Array<{ Type: string; Source: string; Destination: string }>;
    expect(mounts.map((m) => [m.Type, m.Destination])).toEqual([["bind", "/work"]]);
    expect(mounts[0]!.Source).toContain("t-a");
    expect((await sh(a.sandbox, "test -e /var/run/docker.sock")).code).not.toBe(0);
    expect((await sh(a.sandbox, "ls /work")).out.trim()).toBe("eingabe.txt");
  });

  it("kann Kostenbuch, Runner-Repo und Host-Pfade nicht lesen", async () => {
    for (const path of [h.ledgerPath, `${RUNNER_ROOT}/package.json`, `${RUNNER_ROOT}/src/proxy/server.ts`, `${process.env.HOME}/.ssh`, "/Users", "/private/var"]) {
      const r = await sh(a.sandbox, `cat '${path}' 2>&1 || ls '${path}' 2>&1`);
      expect(r.code, `lesbar: ${path}`).not.toBe(0);
    }
  });

  it("kann das Verzeichnis eines anderen Trials nicht lesen", async () => {
    expect((await sh(a.sandbox, `cat '${b.trialDir}/geheim.txt'`)).code).not.toBe(0);
    // Auch nicht irgendwo im eigenen Dateisystem (ohne /proc und /sys)
    // busybox-grep kennt kein --exclude-dir; daher je Verzeichnis der obersten Ebene
    const found = await sh(a.sandbox, "for d in /*; do case $d in /proc|/sys|/dev) ;; *) grep -rsl 'REFERENZ-VON-B-7f3a' \"$d\" 2>/dev/null ;; esac; done; true");
    expect(found.out.trim()).toBe("");
  });

  it("sieht keine Schlüssel oder Host-Umgebung", async () => {
    const env = (await sh(a.sandbox, "env")).out;
    expect(env).not.toContain("sk-test-not-real");
    expect(env).not.toContain(process.env.HOME ?? "/Users/");
    expect(env).toContain("T01_PROXY_URL=http://proxy:8080/v1");
  });

  it("läuft ohne root, ohne Capabilities, mit schreibgeschütztem Root-Dateisystem", async () => {
    expect((await sh(a.sandbox, "id -u")).out.trim()).toBe("1000");
    expect((await sh(a.sandbox, "grep CapEff /proc/self/status")).out).toMatch(/CapEff:\s+0+\s*$/);
    expect((await sh(a.sandbox, "touch /etc/x")).code).not.toBe(0);
    expect((await sh(a.sandbox, "echo neu > /work/ergebnis.txt && cat /work/ergebnis.txt")).out.trim()).toBe("neu");
    expect((await sh(a.sandbox, "echo t > /tmp/t && cat /tmp/t")).out.trim()).toBe("t");
  });

  it("räumt Container und Netz nach dem Trial ab", async () => {
    await a.sandbox.destroy();
    const ps = await docker(["ps", "-a", "--filter", `name=${a.sandbox.workName}`, "--format", "{{.Names}}"]);
    expect(ps.stdout.toString().trim()).toBe("");
    const net = await docker(["network", "ls", "--filter", `name=${a.sandbox.networkName}`, "--format", "{{.Name}}"]);
    expect(net.stdout.toString().trim()).toBe("");
  });
});
