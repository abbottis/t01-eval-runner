import { createHash } from "node:crypto";
import { access, cp, lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import type { GradeFile, GraderImageKind, TaskEntry } from "../../contracts/index.ts";
import type { ScreenResult, TrialRecord } from "../controller/screen.ts";
import { technicalPart } from "../grading/aggregate.ts";
import { GuardedGraderRunner } from "../grading/artifact-guard.ts";
import { DockerGraderRunner } from "../grading/docker-runner.ts";
import { type GraderRunner, SuiteGrader } from "../grading/suite-grader.ts";
import { ABORTED_GRADES_FILE, type AbortedGrades, abortedLimit, type AbortedTrial, type AbortedWorkResult } from "../reporting/aborted-grades.ts";
import type { ReportData } from "../reporting/report.ts";
import { graderImageKinds, resolveGraderImages, type ResolvedGraderImage } from "../sandbox/grader-images.ts";
import { loadSuite, readSuiteLock } from "../suite/load.ts";
import { packageSha256, sha256File } from "../suite/package-hash.ts";
import { runnerState } from "./runner-state.ts";

/**
 * `npm run grade-aborted -- --run <laufordner> --suite <export> --lock <lockfile>`
 *
 * Prüft den Arbeitsstand abgebrochener Trials nachträglich mit den deterministischen Gradern der Suite (v0.3.4,
 * Konzept 6.3). Keine Judges, kein Modellaufruf, keine Kosten; die Grader laufen im gepinnten Container ohne Netz.
 *
 * - Suite und Grader-Images müssen genau die des Laufs sein und der Runner ein eindeutiger Commit, sonst startet nichts.
 * - Bearbeitet werden nur eigene Trials des Laufs mit `limit_stopped` ohne Bewertung (Verify: ohne die Screen-Trials).
 * - Gearbeitet wird auf einer Kopie des Arbeitsordners; die Kopie wird danach entfernt, die Rohdaten bleiben unberührt.
 * - Ausgabe ist `aborted-grades.json`. Eine vorhandene Datei wird nie überschrieben; `results.json` ändert sich nicht.
 */

type Images = Partial<Record<GraderImageKind, ResolvedGraderImage>>;

export interface GradeAbortedDeps {
  resolveImages?: (kinds: GraderImageKind[]) => Promise<Images>;
  graderRunner?: (images: Images) => GraderRunner;
  runner?: { version: string; commit: string };
  now?: () => number;
  log?: (s: string) => void;
  err?: (s: string) => void;
}

const USAGE = "Aufruf: npm run grade-aborted -- --run <laufordner> --suite <pfad> --lock <pfad>";
const RULE = "Konzept 1.6, 6.3 (abgebrochene Aufgaben mit erreichbaren Kriterien) und 7.4 Punkt 3 (Rahmenbruch ohne Bewertung)";

/** Finder-Metadaten sind nie Arbeit des Modells */
const isWorkFile = (path: string) => basename(path) !== ".DS_Store";

async function exists(p: string): Promise<boolean> {
  return access(p).then(() => true, () => false);
}

/** Abweichungen der aufgelösten Images von denen des Laufs; Läufe ohne Angabe gelten als abweichend */
function imageProblems(run: ResolvedGraderImage[] | undefined, now: Images): string[] {
  return Object.values(now).flatMap((i) => {
    const before = run?.find((x) => x.kind === i.kind);
    return before?.image_id && before.image_id === i.image_id ? [] : [`Grader-Image ${i.kind}: Lauf ${before?.image_id ?? "ohne Angabe"}, jetzt ${i.image_id ?? "nicht vorhanden (läuft Docker?)"}`];
  });
}

/** Automatisch entstandene Ordner: installierte Pakete, Git-Daten, Python-Cache */
const GENERATED_DIRS = new Set(["node_modules", ".git", "__pycache__"]);

/** Neue und geänderte Dateien gegenüber den Eingaben der Aufgabe */
async function modelFiles(workDir: string, task: TaskEntry): Promise<AbortedTrial["files"]> {
  const inputs = new Map(task.inputs.map((i) => [i.path, i.sha256]));
  const out: AbortedTrial["files"] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!GENERATED_DIRS.has(e.name)) await walk(full);
      } else if (e.isFile()) {
        const path = relative(workDir, full).split(sep).join("/");
        const sha256 = await sha256File(full);
        const input = inputs.get(path);
        if (input !== sha256) out.push({ path, sha256, bytes: (await lstat(full)).size, state: input ? "changed" : "new" });
      }
    }
  };
  await walk(workDir);
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

function workResult(task: TaskEntry, grades: GradeFile[]): AbortedWorkResult {
  const criteria = task.criteria!;
  const { outcomes, flags } = technicalPart(criteria, grades);
  const technical = criteria.filter((c) => c.check === "deterministic").map((c) => outcomes.get(c.id)!);
  return {
    technical_points: technical.reduce((s, c) => s + (c.points ?? 0), 0),
    technical_max: 2 * technical.length,
    judge_open_points: 2 * (criteria.length - technical.length),
    criteria: technical.map((c) => ({ id: c.id, points: c.points, max: 2, evidence: c.evidence })),
    critical_flags: flags.filter((f) => f.triggered && f.source === "deterministic").map((f) => ({ id: f.id, evidence: f.evidence })),
  };
}

export async function runGradeAborted(argv: string[], deps: GradeAbortedDeps = {}): Promise<number> {
  const log = deps.log ?? ((s: string) => console.log(s));
  const err = deps.err ?? ((s: string) => console.error(s));
  const { values } = parseArgs({ args: argv, options: { run: { type: "string" }, suite: { type: "string" }, lock: { type: "string" } }, strict: true });
  if (!values.run || !values.suite || !values.lock) {
    err(USAGE);
    return 64;
  }
  const dir = resolve(values.run);
  const target = join(dir, ABORTED_GRADES_FILE);
  if (await exists(target)) {
    err(`${target} existiert bereits und wird nicht überschrieben`);
    return 3;
  }
  // Die Datei ist ein bleibender Nachweis: Der Runnerstand muss ein eindeutiger Commit sein
  const runner = deps.runner ?? runnerState();
  if (!/^[0-9a-f]{40}$/.test(runner.commit)) {
    err(`nicht gestartet: Runnerstand nicht eindeutig (${runner.commit}); aus einem unveränderten Git-Checkout starten`);
    return 3;
  }
  const resultsRaw = await readFile(join(dir, "results.json"));
  const result = JSON.parse(resultsRaw.toString("utf8")) as ScreenResult;
  const manifest = (JSON.parse(await readFile(join(dir, "report.json"), "utf8")) as ReportData).manifest;
  // Ab v0.4.0 bewertet der Lauf selbst jeden Versuch am Aufgabenlimit, auch mit den Judges (Konzept 6.3). Eine
  // zweite, nur technische Bewertung daneben wäre widersprüchlich; der Befehl gilt nur für Läufe bis v0.3.5.
  if (gradesLimitsItself(manifest.runner_version)) {
    err(`nicht gestartet: Lauf stammt von Runner ${manifest.runner_version}; ab v0.4.0 sind Versuche am Aufgabenlimit bereits im Lauf bewertet, Outputrahmenbruch und Budgetstopp bleiben ohne Bewertung`);
    return 3;
  }

  // Gleiche Suite wie im Lauf: Lockfile, Paketprüfsumme und Commit
  const suiteDir = resolve(values.suite);
  const suite = await loadSuite({ dir: suiteDir, lock: await readSuiteLock(resolve(values.lock)) });
  const prov = suite.provenance;
  const runProv = manifest.suite.provenance;
  if (prov.mode !== "locked" || runProv.mode !== "locked" || manifest.suite.package_sha256 !== suite.packageSha256 || runProv.commit !== prov.commit) {
    err(`Suite passt nicht zum Lauf: Lauf ${manifest.suite.suite_version} (${manifest.suite.package_sha256}), angegeben ${suite.manifest.suite_version} (${suite.packageSha256})`);
    return 3;
  }

  // Verify-Ergebnisse enthalten auch die Screen-Trials; deren Arbeitsordner liegen im Screen-Ordner
  const own = result.verify ? new Set(result.verify.executed_trial_ids) : null;
  const selected = result.trials.filter((t): t is TrialRecord & { trial_id: string } => t.status === "limit_stopped" && t.trial_id !== null && t.grade === null && (!own || own.has(t.trial_id)));
  const tasks = new Map(suite.manifest.tasks.map((t) => [t.task_id, t]));
  const plan = selected.map((t) => {
    const task = tasks.get(t.task_id);
    if (!task?.criteria) throw new Error(`${t.trial_id}: Aufgabe ${t.task_id} fehlt in der Suite oder hat keine Kriterienliste`);
    const limit = abortedLimit(t.reason, task.n8n_build !== undefined);
    return { trial: t, task, limit, grade: limit === null || limit === "experiment_stop", source: join(dir, "trials", t.trial_id, "work") };
  });
  for (const p of plan) if (!(await exists(p.source))) throw new Error(`Arbeitsordner fehlt: ${p.source}`);

  // Nur deterministische Grader: Images der Judge-Grader sind hier nicht nötig
  const kinds = graderImageKinds(plan.filter((p) => p.grade).map((p) => ({ graders: p.task.graders.filter((g) => g.kind === "deterministic") })));
  const resolveImages = deps.resolveImages ?? ((k: GraderImageKind[]) => resolveGraderImages(k));
  const images = await resolveImages(kinds);
  const problems = imageProblems(manifest.grader_images, images);
  if (problems.length) {
    err(`nicht gestartet: ${problems.join("; ")}`);
    return 3;
  }
  // Hülle (v0.3.5): wie im Lauf, wirkt hier auf die Kopie des Arbeitsordners
  const grader = new SuiteGrader({ runner: new GuardedGraderRunner(deps.graderRunner?.(images) ?? new DockerGraderRunner({ images }), { warn: err }), scoring: suite.manifest.scoring! });

  const trials: AbortedTrial[] = [];
  // Im Laufordner, damit Docker den Pfad sicher einbinden kann
  const tmp = await mkdtemp(join(dir, ".grade-aborted-"));
  try {
    for (const { trial, task, limit, grade, source } of plan) {
      const workDir = join(tmp, trial.trial_id, "work");
      await cp(source, workDir, { recursive: true, verbatimSymlinks: true, filter: isWorkFile });
      const entry: AbortedTrial = {
        trial_id: trial.trial_id,
        task_id: trial.task_id,
        reason: trial.reason,
        outcome: "not_graded",
        limit,
        error: null,
        files: await modelFiles(workDir, task),
        work_sha256: await packageSha256(workDir),
        result: null,
      };
      if (grade) {
        try {
          entry.result = workResult(task, await grader.deterministicGrades({ task, suiteDir, workDir }));
          entry.outcome = "graded";
        } catch (e) {
          // Ist Docker inzwischen weg, sagt der Fehler nichts über den Arbeitsstand: nichts schreiben
          const gone = imageProblems(manifest.grader_images, await resolveImages(kinds));
          if (gone.length) throw new Error(`abgebrochen bei ${trial.trial_id}, nichts geschrieben: ${gone.join("; ")}`);
          entry.outcome = "grader_error";
          entry.error = (e as Error).message.trim();
        }
      }
      trials.push(entry);
      log(`${trial.trial_id}: ${entry.result ? `${entry.result.technical_points} von ${entry.result.technical_max} technisch` : entry.error ? `Grader-Fehler: ${entry.error}` : `ohne Bewertung (${limit})`}`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  const out: AbortedGrades = {
    aborted_grades_version: 1,
    rule: RULE,
    run_id: result.run_id,
    experiment_id: result.experiment_id,
    results_sha256: createHash("sha256").update(resultsRaw).digest("hex"),
    created_at: new Date((deps.now ?? Date.now)()).toISOString(),
    runner,
    suite: { suite_id: suite.manifest.suite_id, suite_version: suite.manifest.suite_version, package_sha256: suite.packageSha256, release: prov.release, commit: prov.commit },
    grader_images: Object.values(images).map((i) => ({ kind: i.kind, ref: i.ref, image_id: i.image_id })),
    trials,
  };
  // flag wx: eine gleichzeitig entstandene Datei wird nie überschrieben
  await writeFile(target, `${JSON.stringify(out, null, 2)}\n`, { flag: "wx" });
  const count = (o: AbortedTrial["outcome"]) => trials.filter((t) => t.outcome === o).length;
  log(JSON.stringify({ run_id: result.run_id, file: target, trials: trials.length, graded: count("graded"), not_graded: count("not_graded"), grader_error: count("grader_error") }));
  log(`Bericht des Laufs neu erzeugen: npm run report -- --run ${values.run}`);
  return 0;
}

/** Runnerstand ab v0.4.0: Der Lauf bewertet Versuche am Aufgabenlimit selbst. Unlesbare Versionen gelten als alt. */
export function gradesLimitsItself(runnerVersion: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(runnerVersion);
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 0 || minor >= 4;
}
