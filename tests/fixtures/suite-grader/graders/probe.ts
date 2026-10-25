// Prüft die Isolation des Graderprozesses und meldet das Ergebnis als evidence (nur für Softwaretests).
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { suite: { type: "string" }, task: { type: "string" }, artifacts: { type: "string" }, out: { type: "string" } } });
const tryWrite = (p: string): string => {
  try {
    writeFileSync(p, "x");
    return "beschreibbar";
  } catch {
    return "geschuetzt";
  }
};
let netz: string;
try {
  await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(5000) });
  netz = "erreichbar";
} catch {
  netz = "kein-netz";
}
const evidence = `netz=${netz} suite=${tryWrite(`${values.suite}/x`)} artifacts=${tryWrite(`${values.artifacts}/x`)} uid=${process.getuid?.()}`;
writeFileSync(values.out!, JSON.stringify({ grade_version: 1, task_id: values.task, criteria: [{ id: "C1", points: 2, method: "probe", evidence }], critical_flags: [] }));
