// Platzhalter-Grader für Softwaretests: versteckter Test gegen den Endzustand (kein A6-Suiteinhalt).
// Aufruf: node /suite/graders/a6.ts --suite /suite --task A6 --artifacts /artifacts --out /out/grade.json
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { suite: { type: "string" }, task: { type: "string" }, artifacts: { type: "string" }, out: { type: "string" } } });
// Artefakte sind schreibgeschützt: Kopie nach /tmp
const work: string = "/tmp/repo";
cpSync(`${values.artifacts}/inputs/repo`, work, { recursive: true });
copyFileSync(`${values.suite}/hidden/sum.hidden.test.js`, `${work}/sum.hidden.test.js`);
const r = spawnSync(process.execPath, ["--test", "sum.hidden.test.js"], { cwd: work, encoding: "utf8" });
const ok: boolean = r.status === 0;
const evidence: string = (r.stdout ?? "").split("\n").filter((l) => /^# (pass|fail)/.test(l)).join("; ");
writeFileSync(
  values.out!,
  JSON.stringify({
    grade_version: 1,
    task_id: values.task,
    criteria: Array.from({ length: 10 }, (_, i) => ({ id: `C${i + 1}`, points: ok ? 2 : 0, method: "versteckter-test", evidence })),
    critical_flags: [],
  }),
);
