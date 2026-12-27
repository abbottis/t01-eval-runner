import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { OUTPUT_OVERRUN_REASON } from "../accounting/ledger.ts";
import type { TrialRecord } from "../controller/screen.ts";
import { formatIssues } from "../util/zod-issues.ts";

/**
 * Arbeitsstand abgebrochener Trials (v0.3.4, Konzept 6.3 „mit erreichbaren Kriterien … in der Auswertung“).
 * `npm run grade-aborted` schreibt `aborted-grades.json` in den Laufordner, `npm run report` liest sie.
 * Status, Quoten, `results.json` und Kostenbuch ändern sich dadurch nie; Punkte stammen nur aus deterministischen Gradern.
 */

export const ABORTED_GRADES_FILE = "aborted-grades.json";

/**
 * Warum ein Arbeitsstand keine oder nur eingeschränkt aussagekräftige Punkte hat:
 * - `output_overrun`: Outputrahmen des Trials überschritten, keine Bewertung (Konzept 7.4 Punkt 3, Tobias 2026-12-27)
 * - `n8n_execution`: Aufgabe braucht eine n8n-Ausführung, die nach dem Abbruch nicht stattfand (A7)
 * - `experiment_stop`: Budgetgrenze oder Stopp des Experiments; Punkte ja, aber keine Aussage über das Modell
 */
export const AbortedLimit = z.enum(["output_overrun", "n8n_execution", "experiment_stop"]);
export type AbortedLimit = z.infer<typeof AbortedLimit>;

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const AbortedWorkResult = z.object({
  /** Summe der technischen Kriterien und ihr Höchstwert */
  technical_points: z.number(),
  technical_max: z.number(),
  /** Punkte der Judge-Kriterien; nie bewertet, da ohne Modellaufruf */
  judge_open_points: z.number(),
  criteria: z.array(z.object({ id: z.string(), points: z.number().nullable(), max: z.number(), evidence: z.array(z.string()) })),
  /** Nur ausgelöste, deterministisch nachgewiesene Flags */
  critical_flags: z.array(z.object({ id: z.string(), evidence: z.string() })),
});
export type AbortedWorkResult = z.infer<typeof AbortedWorkResult>;

export const AbortedTrial = z.object({
  trial_id: z.string().min(1),
  task_id: z.string().min(1),
  reason: z.string().nullable(),
  outcome: z.enum(["graded", "not_graded", "grader_error"]),
  limit: AbortedLimit.nullable(),
  /** Fehlertext bei `grader_error`, sonst null */
  error: z.string().nullable(),
  /** Vom Modell angelegte oder geänderte Dateien, ohne unveränderte Eingaben, installierte Pakete und Python-Cache */
  files: z.array(z.object({ path: z.string(), sha256: Sha256, bytes: z.number(), state: z.enum(["new", "changed"]) })),
  /** Prüfsumme des gesamten Arbeitsordners, Verfahren wie bei der Suite (`packageSha256`) */
  work_sha256: Sha256,
  result: AbortedWorkResult.nullable(),
});
export type AbortedTrial = z.infer<typeof AbortedTrial>;

export const AbortedGrades = z.object({
  aborted_grades_version: z.literal(1),
  rule: z.string(),
  run_id: z.string(),
  experiment_id: z.string(),
  /** Prüfsumme der `results.json`, zu der diese Datei gehört */
  results_sha256: Sha256,
  created_at: z.string(),
  runner: z.object({ version: z.string(), commit: z.string() }),
  suite: z.object({ suite_id: z.string(), suite_version: z.string(), package_sha256: Sha256, release: z.string(), commit: z.string() }),
  grader_images: z.array(z.object({ kind: z.string(), ref: z.string(), image_id: z.string().nullable() })),
  trials: z.array(AbortedTrial),
});
export type AbortedGrades = z.infer<typeof AbortedGrades>;

/** Budgetgrenze oder Stopp des Experiments: Der Abbruch liegt nicht am Modell */
const EXPERIMENT_STOP = /^(budget_(role|total)\b|Experiment gestoppt)/;

/** Ausnahme für einen Abbruchgrund; `needsExecution`: Aufgabe wird über eine n8n-Ausführung bewertet */
export function abortedLimit(reason: string | null, needsExecution: boolean): AbortedLimit | null {
  if ((reason ?? "").startsWith(OUTPUT_OVERRUN_REASON)) return "output_overrun";
  if (needsExecution) return "n8n_execution";
  return EXPERIMENT_STOP.test(reason ?? "") ? "experiment_stop" : null;
}

/** Nachweis der Datei für `publication.json` */
export interface AbortedSource {
  run_id: string;
  sha256: string;
  created_at: string;
  runner: { version: string; commit: string };
}

export interface AbortedWork {
  /** Arbeitsstände nach Trial-ID */
  trials: Map<string, AbortedTrial>;
  sources: AbortedSource[];
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/**
 * Liest `aborted-grades.json` aus den Laufordnern (Verify: Screen und eigener Lauf). Ohne Datei: null.
 * Eine ungültige Datei oder eine, die nicht zur `results.json` ihres Ordners passt, ist ein Fehler, kein stilles Weglassen.
 */
export async function loadAbortedWork(dirs: string[], records: TrialRecord[]): Promise<AbortedWork | null> {
  const out: AbortedWork = { trials: new Map(), sources: [] };
  const byId = new Map(records.filter((r) => r.trial_id).map((r) => [r.trial_id!, r]));
  for (const dir of [...new Set(dirs)]) {
    let raw: string;
    try {
      raw = await readFile(join(dir, ABORTED_GRADES_FILE), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    const parsed = AbortedGrades.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error(formatIssues(join(dir, ABORTED_GRADES_FILE), parsed.error).join("; "));
    const file = parsed.data;
    if (sha256(await readFile(join(dir, "results.json"))) !== file.results_sha256) throw new Error(`${join(dir, ABORTED_GRADES_FILE)} gehört nicht zur results.json dieses Ordners`);
    for (const t of file.trials) {
      const r = byId.get(t.trial_id);
      if (!r || r.status !== "limit_stopped" || r.grade !== null) throw new Error(`${ABORTED_GRADES_FILE}: ${t.trial_id} ist in diesem Bericht kein unbewerteter Abbruch`);
      out.trials.set(t.trial_id, t);
    }
    out.sources.push({ run_id: file.run_id, sha256: sha256(raw), created_at: file.created_at, runner: file.runner });
  }
  return out.sources.length ? out : null;
}

const points = (n: number) => (n === 1 ? "1 Punkt" : `${n} Punkte`);

/** Kurztext für die Statusspalte der Trialtabelle; null ohne Punkte */
export function abortedStatusText(t: AbortedTrial): string | null {
  if (!t.result) return null;
  const r = t.result;
  return [
    `Arbeitsstand ${r.technical_points} von ${r.technical_max} technisch`,
    ...(r.judge_open_points ? [`${points(r.judge_open_points)} Judge offen`] : []),
    // Volle Punkte trotz kritischem Fehler dürfen nicht ohne den Fehler dastehen
    ...(r.critical_flags.length ? [`kritischer Fehler: ${r.critical_flags.map((f) => f.id).join(", ")}`] : []),
    ...(t.limit === "experiment_stop" ? ["nicht aussagekräftig für das Modell"] : []),
  ].join(", ");
}

const LIMIT_TEXT: Record<AbortedLimit, string> = {
  output_overrun: "keine Bewertung: Der Versuch erhielt mehr Output als sein Rahmen erlaubt (Konzept 7.4 Punkt 3)",
  n8n_execution: "nicht prüfbar: Die Bewertung braucht eine n8n-Ausführung, die nach dem Abbruch nicht stattfand",
  experiment_stop: "nicht aussagekräftig für das Modell: Budgetgrenze oder Stopp des Experiments beendete den Versuch",
};

/** Hinweistext; ein nicht prüfbarer Trial an der Budgetgrenze nennt beide Gründe */
function limitText(limit: AbortedLimit | null, reason: string | null): string {
  if (!limit) return "–";
  const stopped = limit === "n8n_execution" && EXPERIMENT_STOP.test(reason ?? "");
  return LIMIT_TEXT[limit] + (stopped ? `; ${LIMIT_TEXT.experiment_stop}` : "");
}

export const ABORTED_HEAD = ["Aufgabe", "Abbruchgrund", "Dateien des Modells", "Technische Punkte", "Judge offen", "Kritische Fehler", "Hinweis"];

/** Zeile der Tabelle „Arbeitsstand bei Abbruch“; `work` fehlt, wenn der Lauf des Trials nicht nachgeprüft wurde */
export function abortedRow(label: string, reason: string | null, work: AbortedTrial | undefined): string[] {
  if (!work) return [label, reason ?? "–", "–", "–", "–", "–", "nicht nachgeprüft (npm run grade-aborted fehlt für diesen Lauf)"];
  const r = work.result;
  const lost = (r?.criteria ?? []).filter((c) => c.points === null || c.points < c.max).map((c) => `${c.id} ${c.points ?? "offen"}`);
  const files = work.files.map((f) => `${f.path}${f.state === "changed" ? " (geändert)" : ""}`);
  return [
    label,
    reason ?? "–",
    files.join(", ") || "keine",
    r ? `${r.technical_points} von ${r.technical_max}${lost.length ? ` (${lost.join(", ")})` : ""}` : "–",
    r ? points(r.judge_open_points) : "–",
    r ? r.critical_flags.map((f) => f.id).join(", ") || "keine" : "–",
    work.outcome === "grader_error" ? `Grader-Fehler: ${work.error}` : limitText(work.limit, work.reason),
  ];
}

export const ABORTED_NOTE =
  "Der Arbeitsstand ist kein bestandenes Ergebnis und zählt in keiner Quote: Der Versuch endete an einer Grenze, bevor das Modell den Abschluss meldete. Die Punkte stammen aus einer nachträglichen technischen Prüfung der vorhandenen Dateien mit denselben Gradern wie bei abgeschlossenen Versuchen. Judge-Kriterien wurden nicht bewertet. Status, Kosten und results.json bleiben unverändert.";

/** Der Rahmenprompt (`piSystemPrompt`) und die n8n-Aufträge enthalten keine Trialgrenzen */
export const LIMITS_UNKNOWN_SENTENCE = "Der Runner teilt den Modellen die Request-, Token- und Zeitgrenzen der Versuche nicht mit; ein Modell kann seine Arbeit daher nicht darauf einteilen.";

const CSV_HEAD = ["trial_id", "task_id", "outcome", "limit", "technical_points", "technical_max", "judge_open_points", "critical_flags", "files", "work_sha256", "reason", "error"];

/** `aborted-work.csv`: eine Zeile je nachgeprüftem Abbruch; leere Zelle = nicht bewertet, nie 0 */
export function renderAbortedCsv(trials: AbortedTrial[]): string {
  const cell = (v: unknown) => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const row = (t: AbortedTrial) => [
    t.trial_id, t.task_id, t.outcome, t.limit, t.result?.technical_points, t.result?.technical_max, t.result?.judge_open_points,
    t.result?.critical_flags.map((f) => f.id).join(" "), t.files.map((f) => f.path).join("; "), t.work_sha256, t.reason, t.error,
  ];
  return `${[CSV_HEAD.join(","), ...trials.map((t) => row(t).map(cell).join(","))].join("\n")}\n`;
}
