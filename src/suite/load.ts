import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { N8nAllowlist, N8nCases, RUNNER_API_SUPPORTED, SuiteLock, SuiteManifest } from "../../contracts/index.ts";
import { formatIssues } from "../util/zod-issues.ts";
import { packageSha256, sha256File } from "./package-hash.ts";

export const MANIFEST_FILE = "manifest.json";

export class SuiteContractError extends Error {
  constructor(readonly issues: string[]) {
    super(`Suite nicht ladbar:\n- ${issues.join("\n- ")}`);
    this.name = "SuiteContractError";
  }
}

export type SuiteProvenance =
  | { mode: "locked"; release: string; commit: string }
  // Lokaler Entwicklungsstand: im Ergebnis immer als unveröffentlicht kennzeichnen (Konzept 3.2)
  | { mode: "dev_unreleased"; path: string };

export interface LoadedSuite {
  manifest: SuiteManifest;
  packageSha256: string;
  provenance: SuiteProvenance;
}

export interface LoadSuiteOptions {
  dir: string;
  /** Gesperrter Stand. Ohne Lock nur mit ausdrücklichem devMode. */
  lock?: SuiteLock;
  devMode?: boolean;
}

export async function readSuiteLock(path: string): Promise<SuiteLock> {
  const parsed = SuiteLock.safeParse(JSON.parse(await readFile(path, "utf8")));
  if (!parsed.success) throw new SuiteContractError(formatIssues("Lockfile", parsed.error));
  return parsed.data;
}

/**
 * Lädt und prüft eine Suite, bevor irgendein kostenpflichtiger Aufruf stattfindet
 * (Abnahmetests 41 und 42). Wirft bei jeder Abweichung.
 */
export async function loadSuite(opts: LoadSuiteOptions): Promise<LoadedSuite> {
  const { dir, lock, devMode = false } = opts;
  if (!lock && !devMode) {
    throw new SuiteContractError(["kein Lockfile angegeben; ungesperrte Suite nur im Entwicklungsmodus"]);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(dir, MANIFEST_FILE), "utf8"));
  } catch (e) {
    throw new SuiteContractError([`${MANIFEST_FILE} nicht lesbar: ${(e as Error).message}`]);
  }
  const parsed = SuiteManifest.safeParse(raw);
  if (!parsed.success) throw new SuiteContractError(formatIssues("Manifest", parsed.error));
  const manifest = parsed.data;

  const issues: string[] = [];
  if (!RUNNER_API_SUPPORTED.includes(manifest.runner_api)) {
    issues.push(`Suite verlangt Runner-Schnittstelle ${manifest.runner_api}, dieser Runner bietet ${RUNNER_API_SUPPORTED.join(" und ")}`);
  }

  for (const task of manifest.tasks) {
    const build = task.n8n_build;
    for (const ref of [task.briefing, task.rubric, ...task.inputs, ...(task.workflow ? [task.workflow] : []), ...(build ? [build.allowlist, build.fixture_server.cases] : [])]) {
      let actual: string;
      try {
        actual = await sha256File(join(dir, ref.path));
      } catch {
        issues.push(`${task.task_id}: Datei fehlt: ${ref.path}`);
        continue;
      }
      if (actual !== ref.sha256) issues.push(`${task.task_id}: Prüfsumme weicht ab: ${ref.path}`);
    }
    // Ausführungsschritt (v0.4.0): Jede gelistete Datei muss als reguläre Datei im Suitepaket liegen (die
    // Paketprüfsumme deckt sie ab). Ein Verweis könnte im Ausführungscontainer auf anderes zeigen als im Paket.
    for (const g of task.graders) {
      for (const path of g.execution ? [g.execution.entrypoint, ...g.execution.files] : []) {
        try {
          if (!(await lstat(join(dir, path))).isFile()) issues.push(`${task.task_id}: Ausführungsschritt: keine reguläre Datei: ${path}`);
        } catch {
          issues.push(`${task.task_id}: Ausführungsschritt: Datei fehlt: ${path}`);
        }
      }
    }
    // A7: Fixtureserver muss im Suitepaket liegen (Paketprüfsumme deckt ihn ab); Allowlist und Fälle müssen gültig sein
    if (build) {
      try {
        await readFile(join(dir, build.fixture_server.entrypoint));
      } catch {
        issues.push(`${task.task_id}: Fixtureserver fehlt: ${build.fixture_server.entrypoint}`);
      }
      try {
        N8nAllowlist.parse(JSON.parse(await readFile(join(dir, build.allowlist.path), "utf8")));
      } catch (e) {
        issues.push(`${task.task_id}: Allowlist ungültig: ${build.allowlist.path} (${(e as Error).message.slice(0, 200)})`);
      }
      try {
        N8nCases.parse(JSON.parse(await readFile(join(dir, build.fixture_server.cases.path), "utf8")));
      } catch (e) {
        issues.push(`${task.task_id}: Fälle ungültig: ${build.fixture_server.cases.path} (${(e as Error).message.slice(0, 200)})`);
      }
    }
  }

  for (const j of manifest.judges?.judges ?? []) {
    let actual: string;
    try {
      actual = await sha256File(join(dir, j.prompt.path));
    } catch {
      issues.push(`Judge ${j.judge_id}: Prompt fehlt: ${j.prompt.path}`);
      continue;
    }
    if (actual !== j.prompt.sha256) issues.push(`Judge ${j.judge_id}: Prüfsumme weicht ab: ${j.prompt.path}`);
  }

  if (manifest.calibration) {
    const ref = manifest.calibration;
    let actual: string | null = null;
    try {
      actual = await sha256File(join(dir, ref.path));
    } catch {
      issues.push(`Kalibrierset fehlt: ${ref.path}`);
    }
    if (actual !== null && actual !== ref.sha256) issues.push(`Kalibrierset: Prüfsumme weicht ab: ${ref.path}`);
  }

  const pkgHash = await packageSha256(dir);
  if (lock) {
    if (lock.suite_id !== manifest.suite_id) {
      issues.push(`Lockfile gehört zu Suite ${lock.suite_id}, Manifest ist ${manifest.suite_id}`);
    }
    if (lock.package_sha256 !== pkgHash) {
      issues.push("Paketprüfsumme weicht vom Lockfile ab; Suite wurde verändert oder ist ein anderer Stand");
    }
  }

  if (issues.length > 0) throw new SuiteContractError(issues);

  return {
    manifest,
    packageSha256: pkgHash,
    provenance: lock ? { mode: "locked", release: lock.release, commit: lock.commit } : { mode: "dev_unreleased", path: dir },
  };
}
