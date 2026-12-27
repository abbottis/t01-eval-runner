// v0.3.4: Arbeitsstand abgebrochener Trials (Konzept 6.3, 7.4 Punkt 3). `grade-aborted` ohne Docker mit lokalem
// Graderprozess, danach `report`: Status, Quoten und results.json bleiben unverändert, Ausnahmen tragen ihren Grund.
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraderImageKind } from "../contracts/index.ts";
import { OUTPUT_OVERRUN_REASON } from "../src/accounting/ledger.ts";
import { type GradeAbortedDeps, runGradeAborted } from "../src/cli/grade-aborted-run.ts";
import { runReport } from "../src/cli/report-run.ts";
import type { ScreenResult } from "../src/controller/screen.ts";
import { abortedLimit, abortedRow, type AbortedGrades } from "../src/reporting/aborted-grades.ts";
import type { ReportData } from "../src/reporting/report.ts";
import type { ResolvedGraderImage } from "../src/sandbox/grader-images.ts";
import { packageSha256, sha256File } from "../src/suite/package-hash.ts";
import { LocalGraderRunner } from "./fakes/local-grader-runner.ts";
import { buildFixtureRun, FIXTURE_RUN_ID, type FixtureRun } from "./fakes/report-fixture.ts";

const RENDERER = { version: "0.3.4", commit: "f".repeat(40) };
const COMMIT = "a".repeat(40);
const image = (kind: GraderImageKind, id = "1"): ResolvedGraderImage => ({ kind, ref: `${kind}:test`, image_id: `sha256:${id.repeat(64)}` });
const id = (task: string) => `${FIXTURE_RUN_ID}-${task}`;

/** Technische Kriterien C1–C5, Rest Judge; Punkte aus `ergebnis.txt` ("2 2 2 1 0"), Flag bei `flag.txt`, Absturz bei `absturz.txt` */
const GRADER = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const a = process.argv.slice(2); const arg = (k) => a[a.indexOf(k) + 1]; const dir = arg("--artifacts");
if (existsSync(dir + "/absturz.txt")) { console.error("kaputt"); process.exit(1); }
const f = dir + "/ergebnis.txt";
const pts = existsSync(f) ? readFileSync(f, "utf8").trim().split(" ").map(Number) : [0, 0, 0, 0, 0];
writeFileSync(arg("--out"), JSON.stringify({ grade_version: 1, task_id: arg("--task"),
  criteria: pts.map((points, i) => ({ id: "C" + (i + 1), points, method: "test", evidence: "Beleg " + (i + 1) })),
  critical_flags: [{ id: "wrong_total", triggered: existsSync(dir + "/flag.txt"), evidence: "Summe falsch", source: "deterministic" }] }));
`;

let root: string;
let run: FixtureRun;
let suiteDir: string;
let lockPath: string;

async function put(path: string, content: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return sha256File(path);
}

/** Kleine gesperrte Suite: A2, A3, A5 mit Judge-Kriterien, A7 mit n8n-Ausführung */
async function buildSuite(): Promise<string> {
  suiteDir = join(root, "suite");
  await cp(new URL("./fixtures/suite-judge/", import.meta.url).pathname, suiteDir, { recursive: true });
  await put(join(suiteDir, "graders/grade.mjs"), GRADER);
  const input = { path: "inputs/notiz.md", sha256: await put(join(suiteDir, "inputs/notiz.md"), "Notiz\n") };
  const allowlist = { path: "a7/allowed.json", sha256: await put(join(suiteDir, "a7/allowed.json"), JSON.stringify({ allowlist_version: 1, nodes: ["n8n-nodes-base.webhook"] })) };
  const casesText = await readFile(new URL("./fixtures/n8n-build/cases.json", import.meta.url), "utf8");
  const cases = { path: "a7/cases.json", sha256: await put(join(suiteDir, "a7/cases.json"), casesText) };
  await put(join(suiteDir, "a7/server.mjs"), "");
  const m = JSON.parse(await readFile(join(suiteDir, "manifest.json"), "utf8"));
  const base = m.tasks[0];
  const criteria = Array.from({ length: 10 }, (_, i) => ({ id: `C${i + 1}`, check: i < 5 ? "deterministic" : "judge", scale: "0-1-2", review_on_polar_disagreement: false }));
  const task = (task_id: string, over: object = {}) => ({
    ...base, task_id, inputs: [input], criteria, limits: { ...base.limits, max_minutes: 10 },
    // Judge-Grader im browser-Image: darf für diesen Befehl nicht verlangt werden
    graders: [{ kind: "deterministic", entrypoint: "graders/grade.mjs", timeout_seconds: 30 }, { kind: "judge", entrypoint: "graders/a1-judge.ts", image: "browser" }],
    ...over,
  });
  const n8n_build = {
    artifact: "workflow.json", allowlist, validator_max_calls: 5, build_minutes: 6, run_minutes: 4,
    placeholders: { base_url: "__T01_SERVICES_BASE_URL__", credential: "t01-services" }, fixture_server: { entrypoint: "a7/server.mjs", cases },
  };
  m.tasks = [task("A2"), task("A3"), task("A5", { area: "technical" }), task("A7", { area: "technical", runtime: "pi_n8n", n8n_build })];
  await writeFile(join(suiteDir, "manifest.json"), JSON.stringify(m));
  return writeLock();
}

async function writeLock(): Promise<string> {
  const m = JSON.parse(await readFile(join(suiteDir, "manifest.json"), "utf8"));
  const sha = await packageSha256(suiteDir);
  lockPath = join(root, "lock.json");
  await writeFile(lockPath, JSON.stringify({ lock_version: 1, suite_id: m.suite_id, release: "v0.0.1", commit: COMMIT, package_sha256: sha, source: "test", locked_at: "2026-12-01T00:00:00Z" }));
  return sha;
}

const work = (task: string) => join(run.dir, "trials", id(task), "work");
const readJson = async <T>(f: string) => JSON.parse(await readFile(join(run.dir, f), "utf8")) as T;
const grades = () => readJson<AbortedGrades>("aborted-grades.json");

async function setResults(change: (r: ScreenResult) => void): Promise<void> {
  const r = await readJson<ScreenResult>("results.json");
  change(r);
  await writeFile(join(run.dir, "results.json"), `${JSON.stringify(r, null, 2)}\n`);
}

let messages: string[];
let grader: LocalGraderRunner;
function gradeAborted(deps: GradeAbortedDeps = {}, argv = ["--run", run.dir, "--suite", suiteDir, "--lock", lockPath]) {
  return runGradeAborted(argv, {
    resolveImages: async (kinds) => Object.fromEntries(kinds.map((k) => [k, image(k)])),
    graderRunner: () => grader,
    runner: RENDERER,
    now: () => Date.parse("2026-12-27T20:00:00Z"),
    log: (s) => messages.push(s),
    err: (s) => messages.push(s),
    ...deps,
  });
}
const report = () => runReport(["--run", run.dir], { renderer: RENDERER, log: () => {}, err: (s) => messages.push(s) });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "t01-aborted-"));
  messages = [];
  grader = new LocalGraderRunner();
  run = await buildFixtureRun();
  const sha = await buildSuite();
  // Vier Abbrüche: Rahmenbruch (A2), Zeit (A3), Budgetgrenze (A5), Bauzeit mit n8n-Ausführung (A7)
  const stops: Record<string, string> = { A2: `${OUTPUT_OVERRUN_REASON}: Output 21731 von 20000 Token im Trial`, A3: "Bearbeitungszeit abgelaufen", A5: "budget_role", A7: "Bauzeit abgelaufen (build_minutes 6)" };
  await setResults((r) => {
    for (const t of r.trials) if (stops[t.task_id]) Object.assign(t, { status: "limit_stopped", reason: stops[t.task_id], grade: null });
  });
  const rep = await readJson<ReportData>("report.json");
  rep.manifest.suite = { suite_id: "t01-dev-judge-fixture", suite_version: "0.0.0-dev", package_sha256: sha, provenance: { mode: "locked", release: "v0.0.1", commit: COMMIT } };
  rep.manifest.grader_images = [image("node"), image("browser")];
  await writeFile(join(run.dir, "report.json"), JSON.stringify(rep));
  for (const t of ["A2", "A3", "A5", "A7"]) await put(join(work(t), "inputs/notiz.md"), "Notiz\n");
  await put(join(work("A2"), "ergebnis.txt"), "2 2 2 2 2");
  await put(join(work("A3"), "ergebnis.txt"), "2 2 2 1 0");
  await put(join(work("A5"), "inputs/notiz.md"), "geändert\n");
  await put(join(work("A7"), "workflow.json"), "{}");
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await run.h.cleanup();
  await rm(root, { recursive: true, force: true });
});

describe("grade-aborted", () => {
  it("prüft nur unbewertete Abbrüche, ohne Netz, und lässt Rohdaten unberührt", async () => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Netzaufruf"); }));
    await put(join(work("A3"), ".DS_Store"), "finder");
    await put(join(work("A3"), "__pycache__/auswertung.cpython-313.pyc"), "cache");
    await symlink("ergebnis.txt", join(work("A3"), "verweis.txt"));
    const before = [await readFile(join(run.dir, "results.json"), "utf8"), await packageSha256(join(run.dir, "trials"))];
    const kinds: GraderImageKind[][] = [];
    expect(await gradeAborted({ resolveImages: async (k) => { kinds.push(k); return { node: image("node") }; } }), messages.join("\n")).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(kinds).toEqual([["node"]]);

    const g = await grades();
    expect(g).toMatchObject({ run_id: FIXTURE_RUN_ID, created_at: "2026-12-27T20:00:00.000Z", runner: RENDERER, suite: { commit: COMMIT, release: "v0.0.1" }, grader_images: [image("node")] });
    expect(g.trials.map((t) => [t.task_id, t.outcome, t.limit])).toEqual([
      ["A2", "not_graded", "output_overrun"],
      ["A3", "graded", null],
      ["A5", "graded", "experiment_stop"],
      ["A7", "not_graded", "n8n_execution"],
    ]);
    // Grader lief nur für A3 und A5, auf einer Kopie, ohne Judge-Material
    expect(grader.calls.map((c) => [c.taskId, c.entrypoint])).toEqual([["A3", "graders/grade.mjs"], ["A5", "graders/grade.mjs"]]);
    for (const c of grader.calls) expect(c.artifactsDir).not.toContain(join(run.dir, "trials"));
    const [a2, a3, a5, a7] = g.trials;
    expect(a2!.result).toBeNull();
    expect(a3!.result).toMatchObject({ technical_points: 7, technical_max: 10, judge_open_points: 10, critical_flags: [] });
    expect(a3!.files).toEqual([{ path: "ergebnis.txt", state: "new", bytes: 9, sha256: await sha256File(join(work("A3"), "ergebnis.txt")) }]);
    expect(a5!.files).toMatchObject([{ path: "inputs/notiz.md", state: "changed" }]);
    expect(a7!.files.map((f) => f.path)).toEqual(["workflow.json"]);

    expect([await readFile(join(run.dir, "results.json"), "utf8"), await packageSha256(join(run.dir, "trials"))]).toEqual(before);
    expect((await readdir(run.dir)).filter((f) => f.startsWith(".grade-aborted"))).toEqual([]);

    // Zweiter Aufruf überschreibt nichts
    const first = await readFile(join(run.dir, "aborted-grades.json"), "utf8");
    expect(await gradeAborted()).toBe(3);
    expect(messages.at(-1)).toContain("wird nicht überschrieben");
    expect(await readFile(join(run.dir, "aborted-grades.json"), "utf8")).toBe(first);
  });

  it("lehnt eine veränderte Suite, einen anderen Suitestand und andere Grader-Images ab", async () => {
    await put(join(suiteDir, "graders/grade.mjs"), `${GRADER}\n// geändert`);
    await expect(gradeAborted()).rejects.toThrow(/Paketprüfsumme weicht vom Lockfile ab/);
    // Neues, in sich stimmiges Lockfile: passt zur Suite, aber nicht zum Lauf
    await writeLock();
    expect(await gradeAborted()).toBe(3);
    expect(messages.at(-1)).toMatch(/^Suite passt nicht zum Lauf/);
    await put(join(suiteDir, "graders/grade.mjs"), GRADER);
    await writeLock();
    expect(await gradeAborted({ resolveImages: async () => ({ node: image("node", "2") }) })).toBe(3);
    expect(messages.at(-1)).toMatch(/^nicht gestartet: Grader-Image node: Lauf sha256:1/);
    expect(await gradeAborted({ resolveImages: async () => ({ node: { ...image("node"), image_id: null } }) })).toBe(3);
    expect(messages.at(-1)).toContain("läuft Docker?");
    for (const commit of ["unbekannt", `${COMMIT}+dirty`]) {
      expect(await gradeAborted({ runner: { version: "0.3.4", commit } })).toBe(3);
      expect(messages.at(-1)).toContain("Runnerstand nicht eindeutig");
    }
    expect(await gradeAborted({}, ["--run", run.dir, "--suite", suiteDir])).toBe(64);
    expect(await readdir(run.dir)).not.toContain("aborted-grades.json");
    expect(grader.calls).toEqual([]);
  });

  it("hält einen Graderabsturz fest, schreibt aber nichts, wenn Docker unterwegs ausfällt", async () => {
    await put(join(work("A3"), "absturz.txt"), "");
    let calls = 0;
    await expect(gradeAborted({ resolveImages: async () => ({ node: { ...image("node"), image_id: calls++ ? null : image("node").image_id } }) })).rejects.toThrow(/nichts geschrieben/);
    expect((await readdir(run.dir)).filter((f) => f.includes("aborted"))).toEqual([]);
    expect(await gradeAborted()).toBe(0);
    expect((await grades()).trials[1]).toMatchObject({ outcome: "grader_error", result: null, error: expect.stringContaining("kaputt") });
    expect(await report()).toBe(0);
    expect(await readFile(join(run.dir, "report.md"), "utf8")).toMatch(/\| Grader-Fehler: graders\/grade\.mjs: Exit 1: kaputt \|/);
  });

  it("nimmt im Verify nur die eigenen Trials", async () => {
    await setResults((r) => { r.verify = { screen_run_id: "screen-x", ledger_path: "../screen-x/ledger.sqlite", executed_trial_ids: [id("A5")] }; });
    expect(await gradeAborted()).toBe(0);
    expect((await grades()).trials.map((t) => t.task_id)).toEqual(["A5"]);
  });

  it("ordnet Abbruchgründe den Ausnahmen zu", () => {
    expect(abortedLimit("request_limit", false)).toBeNull();
    expect(abortedLimit("input_limit", false)).toBeNull();
    // Der gewöhnliche Outputabbruch ist kein Rahmenbruch der Route
    expect(abortedLimit("output_limit", false)).toBeNull();
    expect(abortedLimit("budget_total", false)).toBe("experiment_stop");
    expect(abortedLimit("Experiment gestoppt: Inputschätzung unterschritten", false)).toBe("experiment_stop");
    expect(abortedLimit(`${OUTPUT_OVERRUN_REASON}: Output 2 von 1 Token im Trial`, true)).toBe("output_overrun");
    expect(abortedLimit("budget_role", true)).toBe("n8n_execution");
    // A7 an der Budgetgrenze: beide Gründe im Hinweis
    const a7 = (reason: string) => abortedRow("A7", reason, { trial_id: "t", task_id: "A7", reason, outcome: "not_graded", limit: "n8n_execution", error: null, files: [], work_sha256: "0".repeat(64), result: null }).at(-1);
    expect(a7("budget_role")).toMatch(/^nicht prüfbar: .*; nicht aussagekräftig für das Modell: /);
    expect(a7("input_limit")).not.toContain("aussagekräftig");
  });
});

describe("Bericht mit Arbeitsstand", () => {
  const FILES = ["summary.csv", "requests.csv", "rejections.csv", "report.json", "review.json", "charts/ergebnis-knowledge_work.svg", "charts/ergebnis-technical.svg"];
  const snapshot = async () => Object.fromEntries(await Promise.all(FILES.map(async (f) => [f, await readFile(join(run.dir, f), "utf8")])));

  it("zeigt Punkte und Gründe, ändert aber weder Status noch Quote noch Diagramme", async () => {
    await put(join(work("A3"), "flag.txt"), "");
    expect(await report()).toBe(0);
    const before = await snapshot();
    const mdBefore = await readFile(join(run.dir, "report.md"), "utf8");
    const pubBefore = await readJson<{ warnings: string[]; provenance: object }>("publication.json");
    // Ohne Datei: kein Wort zum Arbeitsstand
    expect(mdBefore).not.toMatch(/Arbeitsstand|Trialgrenzen/);
    expect(pubBefore.provenance).not.toHaveProperty("aborted_grades");
    expect(await readdir(run.dir)).not.toContain("aborted-work.csv");

    expect(await gradeAborted()).toBe(0);
    expect(await report(), messages.join("\n")).toBe(0);
    expect(await snapshot()).toEqual(before);

    const md = await readFile(join(run.dir, "report.md"), "utf8");
    const html = await readFile(join(run.dir, "report.html"), "utf8");
    expect(md).toContain("abgebrochen (Bearbeitungszeit abgelaufen); Arbeitsstand 7 von 10 technisch, 10 Punkte Judge offen, kritischer Fehler: wrong_total |");
    expect(md).toContain("abgebrochen (budget_role); Arbeitsstand 0 von 10 technisch, 10 Punkte Judge offen, nicht aussagekräftig für das Modell |");
    // Rahmenbruch ohne Punkte, auch nicht in der Trialtabelle
    expect(md).toContain("| abgebrochen (output_limit (Route überschritt max_tokens): Output 21731 von 20000 Token im Trial) |");
    const section = md.slice(md.indexOf("## Arbeitsstand bei Abbruch"), md.indexOf("## Offene Prüffälle"));
    expect(section).toContain("ist kein bestandenes Ergebnis und zählt in keiner Quote");
    const rows = section.split("\n").filter((l) => /^\| A\d/.test(l));
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatch(/^\| A2 .*\| ergebnis\.txt \| – \| – \| – \| keine Bewertung: .*7\.4 Punkt 3\) \|$/);
    expect(rows[1]).toMatch(/\| ergebnis\.txt, flag\.txt \| 7 von 10 \(C4 1, C5 0\) \| 10 Punkte \| wrong_total \| – \|$/);
    expect(rows[2]).toMatch(/\| inputs\/notiz\.md \(geändert\) \| 0 von 10 .* \| keine \| nicht aussagekräftig für das Modell: .* \|$/);
    expect(rows[3]).toMatch(/\| workflow\.json \| – \| – \| – \| nicht prüfbar: .* \|$/);
    expect(md).toContain("Der Runner teilt den Modellen die Request-, Token- und Zeitgrenzen der Versuche nicht mit");
    expect(html).toContain('<h2 id="abbruch">Arbeitsstand bei Abbruch</h2>');
    expect(html).toContain("7 von 10 (C4 1, C5 0)");
    // Alles außerhalb der neuen Teile bleibt gleich
    const stripped = md.replace(section, "").replace(/^- \*\*Trialgrenzen und Abbrüche:.*\n/m, "").replace(/; Arbeitsstand \d+ von \d+ technisch, 10 Punkte Judge offen[^|]*(?= \|)/g, "");
    expect(stripped).toBe(mdBefore);

    const csv = (await readFile(join(run.dir, "aborted-work.csv"), "utf8")).trim().split("\n");
    expect(csv).toHaveLength(5);
    expect(csv[1]).toContain(",not_graded,output_overrun,,,,,");
    expect(csv[2]).toContain(",graded,,7,10,10,wrong_total,");
    const pub = await readJson<{ warnings: string[]; provenance: { aborted_grades: Array<{ run_id: string; sha256: string }> }; files: Array<{ path: string }> }>("publication.json");
    expect(pub.warnings).toContain("2 abgebrochene(r) Trial(s) mit nachträglich technisch geprüftem Arbeitsstand: kein bestandenes Ergebnis, zählt in keiner Quote");
    expect(pub.provenance.aborted_grades).toEqual([{ run_id: FIXTURE_RUN_ID, sha256: await sha256File(join(run.dir, "aborted-grades.json")), created_at: "2026-12-27T20:00:00.000Z", runner: RENDERER }]);
    expect(pub.files.map((f) => f.path)).toContain("aborted-work.csv");
  });

  it("nennt Abbrüche ohne Nachprüfung und lehnt eine Datei zu anderen Ergebnissen ab", async () => {
    await setResults((r) => { r.verify = { screen_run_id: FIXTURE_RUN_ID, ledger_path: "ledger.sqlite", executed_trial_ids: [id("A3")] }; });
    expect(await gradeAborted()).toBe(0);
    expect(await report(), messages.join("\n")).toBe(0);
    const md = await readFile(join(run.dir, "report.md"), "utf8");
    expect(md.match(/nicht nachgeprüft \(npm run grade-aborted fehlt für diesen Lauf\)/g)).toHaveLength(3);
    await setResults((r) => { r.stop_reason = "anders"; });
    expect(await report()).toBe(1);
    expect(messages.at(-1)).toMatch(/gehört nicht zur results\.json/);
  });
});
