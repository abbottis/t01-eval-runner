// Judge-Material (nur Softwaretests): reicht artikel.md als einen Materialblock weiter. Kein Modellaufruf.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { suite: { type: "string" }, task: { type: "string" }, artifacts: { type: "string" }, out: { type: "string" } } });
const text = readFileSync(`${values.artifacts}/artikel.md`, "utf8");
writeFileSync(values.out!, JSON.stringify({ judge_input_version: 1, task_id: values.task, material: [{ label: "Artikel", text }] }));
