// Deterministischer Teil (nur Softwaretests): C1–C3 je 2 Punkte, wenn artikel.md existiert; C4–C10 offen für die Judges.
// Liegt zusätzlich det-fehler.txt im Artefakt, meldet er einen nachgewiesenen kritischen Fehler (Kalibriertest).
import { existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { suite: { type: "string" }, task: { type: "string" }, artifacts: { type: "string" }, out: { type: "string" } } });
const ok = existsSync(`${values.artifacts}/artikel.md`);
const det = existsSync(`${values.artifacts}/det-fehler.txt`);
const criteria = Array.from({ length: 10 }, (_, i) => ({ id: `C${i + 1}`, points: i < 3 ? (ok ? 2 : 0) : null, method: i < 3 ? "datei" : "judge", evidence: i < 3 ? (ok ? "artikel.md vorhanden" : "artikel.md fehlt") : "" }));
const flags = [{ id: "artikel-fehlt", triggered: !ok, evidence: ok ? "" : "artikel.md fehlt", source: "deterministic" }];
if (det) flags.push({ id: "det-fehler", triggered: true, evidence: "det-fehler.txt", source: "deterministic" });
writeFileSync(values.out!, JSON.stringify({ grade_version: 1, task_id: values.task, criteria, critical_flags: flags }));
