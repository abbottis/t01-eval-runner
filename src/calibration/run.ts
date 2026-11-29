import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import type { ResolvedGraderImage } from "../sandbox/grader-images.ts";
import { join } from "node:path";
import {
  CalibrationReference,
  CalibrationSet,
  type CalibrationConfig,
  type CalibrationItem,
  type CriterionSpec,
  type FxRate,
  type JudgeConfig,
  type JudgeInput,
  type RoutePrice,
  type TaskEntry,
} from "../../contracts/index.ts";
import { Ledger, type RequestRow } from "../accounting/ledger.ts";
import { nanoToUsd } from "../accounting/money.ts";
import { reconcileWithBackoff } from "../accounting/reconcile.ts";
import { perToken } from "../accounting/usage.ts";
import { judgeTrialId, ProxyJudgePanel } from "../controller/judge-panel.ts";
import { aggregate } from "../grading/aggregate.ts";
import { buildJudgeMessages, type JudgeVoteResult, MAX_JUDGE_ATTEMPTS, runJudge } from "../grading/judge.ts";
import { type GraderRunner, SuiteGrader } from "../grading/suite-grader.ts";
import { PROVISIONAL_TOKENIZER_FACTOR } from "../profile/load.ts";
import { JUDGE_TOKENIZER_FACTORS, type JudgeFactor, judgeTokenizerFactor } from "../accounting/tokenizer-factors.ts";
import { DEFAULT_REASONING_SHARE } from "../proxy/params.ts";
import { ModelProxy } from "../proxy/server.ts";
import { isReasoningExhausted } from "../reporting/report.ts";
import { sha256File } from "../suite/package-hash.ts";
import type { LoadedSuite } from "../suite/load.ts";
import { formatIssues } from "../util/zod-issues.ts";
import { type CalibrationJudgment, computeMetrics, type GroupMetrics } from "./metrics.ts";
import { renderCalibrationMarkdown } from "./render.ts";

/**
 * Kalibrierung und Vorprüfung der Judges (Etappe C.3, Konzept 6.1, Abnahmetest 45).
 * Bewertet vorhandene Artefakte aus dem Kalibrierset der Suite; es gibt keinen Kandidatenaufruf.
 * Deterministische Grader und Judge-Material laufen wie im Screen im Container ohne Netz, die Judges über
 * den Proxy mit Rolle `judge`. Fehlerhafte Artefakte werden immer von den Judges bewertet, auch wenn ein
 * deterministischer Grader sie schon durchfallen lässt. Das Ergebnis ist ein Befund, keine Freigabe.
 */

export type CalibrationMode = "vorpruefung" | "kalibrierung";

/** Vorprüfung: je Aufgabe so viele Artefakte, eine Wiederholung (Plan K, 2026-11-08). */
export const PRECHECK_TASKS = ["A1", "A2"] as const;
export const PRECHECK_ITEMS_PER_TASK = 2;
/** Pflicht je Aufgabe mit Judge-Kriterien in der vollen Kalibrierung */
export const MIN_ITEMS_PER_KIND = 3;

export interface CalibrateOptions {
  suite: LoadedSuite;
  suiteDir: string;
  config: CalibrationConfig;
  mode: CalibrationMode;
  /** Nur diese Artefakte; ohne Angabe die Standardauswahl des Modus */
  itemIds?: string[];
  fx: FxRate;
  apiKey: string;
  upstreamBaseUrl: string;
  /** Tarife je judge_id (bei fester Route der Endpunktpreis) */
  judgePrices: Record<string, RoutePrice>;
  /** Tokenizer-Faktoren je Judge-Modell; Standard: Runner-Tabelle. */
  judgeTokenizerFactors?: { version: string; factors: Readonly<Record<string, number>> };
  graderRunner: GraderRunner;
  outRoot: string;
  runner: { version: string; commit: string; grader_images?: ResolvedGraderImage[] };
  /** Git-Commit des Suite-Checkouts bei `--dev` (Konzept 12: beide exakten Quellstände); bei `--lock` steht er in der Herkunft */
  suiteCommit?: string | null;
  now?: () => number;
  fetchImpl?: typeof fetch;
  reconcileSleep?: (ms: number) => Promise<void>;
}

export interface CallRecord {
  item_id: string;
  task_id: string;
  repeat: number;
  judge_id: string;
  model: string;
  request_id: string;
  attempt: number;
  status: RequestRow["status"];
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  reasoning_share: number | null;
  /** Reasoning-Deckel des Requests (Anteil × max_tokens); null bei thinking off */
  reasoning_cap: number | null;
  reasoning_within_cap: boolean | null;
  reasoning_exhausted: boolean;
  cost_usd: number | null;
  cost_source: RequestRow["cost_source"];
  error: string | null;
}

export interface VoteCheck {
  item_id: string;
  repeat: number;
  judge_id: string;
  /** valid: beim ersten Versuch; valid_after_retry; invalid; missing */
  validity: "valid" | "valid_after_retry" | "invalid" | "missing";
  attempts: number;
  error: string | null;
  /** Belegstellen, die wörtlich (Leerraum normalisiert) im Prüfmaterial stehen */
  evidence_found: number;
  evidence_total: number;
}

export interface CalibrationReport {
  calibration_report_version: 1;
  run_id: string;
  mode: CalibrationMode;
  started: boolean;
  stop_reason: string | null;
  created_at: string;
  runner: { version: string; commit: string; grader_images?: ResolvedGraderImage[] };
  suite: { suite_id: string; suite_version: string; provenance: LoadedSuite["provenance"]; commit: string | null };
  pair: { pair_id: string; pair_version: string; judges: Array<{ judge_id: string; model: string; provider_order: string[] | null; prompt_sha256: string; price: RoutePrice | null; tokenizer_factor?: JudgeFactor }> } | null;
  /** Version der Judge-Faktortabelle im Runner; fehlt in Berichten bis 55a5075 */
  tokenizer_table_version?: string;
  fx: FxRate;
  budget_eur: number;
  repeats: number;
  worst_case_eur: number | null;
  items: Array<{ item_id: string; task_id: string; kind: CalibrationItem["kind"]; reference: "reviewed" | "draft" | "none"; error: string | null }>;
  groups: GroupMetrics[];
  vote_checks: VoteCheck[];
  calls: CallRecord[];
  totals: { calls: number; cost_usd: number | null; cost_eur: number | null; open_requests: number };
  notes: string[];
}

export interface CalibrateResult {
  run_id: string;
  out_dir: string;
  started: boolean;
  stop_reason: string | null;
  report: CalibrationReport;
}

interface LoadedItem {
  item: CalibrationItem;
  task: TaskEntry;
  reference: CalibrationReference | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Kalibrierset und Referenzen laden; Prüfsummen jeder Referenz gegen das Set. */
export async function loadCalibrationSet(suite: LoadedSuite, suiteDir: string): Promise<{ items: LoadedItem[]; issues: string[] }> {
  const ref = suite.manifest.calibration;
  if (!ref) return { items: [], issues: ["Suite-Manifest nennt kein Kalibrierset (calibration)"] };
  const parsed = CalibrationSet.safeParse(JSON.parse(await readFile(join(suiteDir, ref.path), "utf8")));
  if (!parsed.success) return { items: [], issues: formatIssues("Kalibrierset", parsed.error) };
  const issues: string[] = [];
  const items: LoadedItem[] = [];
  for (const item of parsed.data.items) {
    const task = suite.manifest.tasks.find((t) => t.task_id === item.task_id);
    if (!task) {
      issues.push(`${item.item_id}: Aufgabe ${item.task_id} fehlt im Manifest`);
      continue;
    }
    if (!task.criteria?.some((c) => c.check === "judge") || !task.graders.some((g) => g.kind === "judge")) {
      issues.push(`${item.item_id}: Aufgabe ${item.task_id} hat keine Judge-Kriterien oder keinen Judge-Grader`);
      continue;
    }
    let reference: CalibrationReference | null = null;
    if (item.reference) {
      let actual: string | null = null;
      try {
        actual = await sha256File(join(suiteDir, item.reference.path));
      } catch {
        issues.push(`${item.item_id}: Referenz fehlt: ${item.reference.path}`);
      }
      if (actual !== null && actual !== item.reference.sha256) issues.push(`${item.item_id}: Prüfsumme der Referenz weicht ab`);
      if (actual === item.reference.sha256) {
        const r = CalibrationReference.safeParse(JSON.parse(await readFile(join(suiteDir, item.reference.path), "utf8")));
        if (!r.success) issues.push(...formatIssues(`${item.item_id} Referenz`, r.error));
        else if (r.data.item_id !== item.item_id || r.data.task_id !== item.task_id) issues.push(`${item.item_id}: Referenz gehört zu ${r.data.item_id}/${r.data.task_id}`);
        else {
          const semantic = new Set(task.criteria.filter((c) => c.check === "judge").map((c) => c.id));
          const got = new Set(r.data.criteria.map((c) => c.id));
          const missing = [...semantic].filter((id) => !got.has(id));
          const extra = [...got].filter((id) => !semantic.has(id));
          if (missing.length || extra.length) issues.push(`${item.item_id}: Referenzkriterien passen nicht zu den Judge-Kriterien (fehlend: ${missing.join(", ") || "-"}; zusätzlich: ${extra.join(", ") || "-"})`);
          else reference = r.data;
        }
      }
    }
    items.push({ item, task, reference });
  }
  return { items, issues };
}

/** Auswahl nach Modus; liefert Gründe, nicht zu starten. */
export function selectItems(all: LoadedItem[], mode: CalibrationMode, itemIds: string[] | undefined): { selected: LoadedItem[]; blockers: string[] } {
  const blockers: string[] = [];
  let selected: LoadedItem[];
  if (itemIds?.length) {
    const unknown = itemIds.filter((id) => !all.some((i) => i.item.item_id === id));
    if (unknown.length) blockers.push(`unbekannte Artefakte: ${unknown.join(", ")}`);
    selected = all.filter((i) => itemIds.includes(i.item.item_id));
  } else if (mode === "vorpruefung") {
    selected = [];
    for (const t of PRECHECK_TASKS) {
      const ofTask = all.filter((i) => i.task.task_id === t && i.item.kind !== "control");
      // Möglichst ein gutes und ein fehlerhaftes Artefakt je Aufgabe
      const pick = [ofTask.find((i) => i.item.kind === "good"), ofTask.find((i) => i.item.kind === "faulty")].filter((x): x is LoadedItem => !!x);
      for (const i of ofTask) if (pick.length < PRECHECK_ITEMS_PER_TASK && !pick.includes(i)) pick.push(i);
      if (pick.length < PRECHECK_ITEMS_PER_TASK) blockers.push(`${t}: nur ${pick.length} von ${PRECHECK_ITEMS_PER_TASK} Artefakten für die Vorprüfung`);
      selected.push(...pick.slice(0, PRECHECK_ITEMS_PER_TASK));
    }
  } else {
    selected = all;
    // Mindestumfang je Aufgabe (Plan K); mit --items bewusst ein Ausschnitt, dann keine Prüfung
    for (const task of new Set(all.map((i) => i.task.task_id))) {
      for (const kind of ["good", "faulty"] as const) {
        const n = all.filter((i) => i.task.task_id === task && i.item.kind === kind).length;
        if (n < MIN_ITEMS_PER_KIND) blockers.push(`${task}: ${n} ${kind}-Artefakte, mindestens ${MIN_ITEMS_PER_KIND} nötig`);
      }
    }
  }
  if (mode === "kalibrierung") {
    // Konzept 6.1: Gegenprüfung nur gegen menschlich geprüfte Urteile
    const unreviewed = selected.filter((i) => !i.reference?.reviewed_by).map((i) => i.item.item_id);
    if (unreviewed.length) blockers.push(`Referenz nicht als geprüft markiert: ${unreviewed.join(", ")}`);
  }
  if (!selected.length) blockers.push("kein Artefakt ausgewählt");
  return { selected, blockers };
}

/** Worst Case: Artefakte × Wiederholungen × beide Judges × Versuche × Limits × Tarif. */
export function calibrationWorstCaseUsd(judgments: number, judges: JudgeConfig[], prices: Record<string, RoutePrice>): { usd: number; missing: string[] } {
  let per = 0;
  const missing: string[] = [];
  for (const j of judges) {
    const p = prices[j.judge_id];
    if (!p) {
      missing.push(j.judge_id);
      continue;
    }
    const inputRate = Math.max(perToken(p, "input"), perToken(p, "cache_write"), perToken(p, "cache_read"));
    per += MAX_JUDGE_ATTEMPTS * (j.limits.max_input_tokens * inputRate + j.limits.max_output_tokens * perToken(p, "output") + p.request_fee);
  }
  return { usd: per * judgments, missing };
}

/**
 * Für den Belegvergleich: Anführungszeichen, Markdown-Auszeichnung und weiche Trennstriche entfernen, Leerraum
 * zusammenfassen, Kleinschreibung (Befund Kalibrierung 2026-11-10: Judges ändern Groß/Klein am Satzanfang).
 */
export function normEvidence(s: string): string {
  return s.replace(/\u00ad/g, "").replace(/[„“”"«»‚‘’`*_#]/g, "").replace(/\s+/g, " ").trim().toLocaleLowerCase("de");
}

/** Silbentrennung aus PDF-Text auflösen („Zeit- raum“ → „Zeitraum“); nur für das Material, als zweite Lesart. */
export function dehyphenate(s: string): string {
  return s.replace(/(\p{L})- (\p{Ll})/gu, "$1$2");
}

/** Bisherige Lesart: nur Spannen ab 8 Zeichen; kurze Werte wie "must" bleiben unverbraucht. */
const QUOTED_LONG = /[„“"«]([^„“”"«»]{8,}?)[“”"»]/g;
/**
 * Paarweise Lesart: "…" schließt nur mit " (mit \" darin), „…“ und “…” mit “ oder ”, «…» mit ». Kurze Werte werden
 * verbraucht, sonst öffnet ihr schließendes Zeichen ein Scheinzitat über den Text des Judges dazwischen, etwa
 * "must". plan.json: "estimate_id" (Befund Kalibrierung 2026-11-29, A3).
 */
const QUOTED_PAIRED = /"((?:[^"\\]|\\.)*)"|[„“]([^„“”]*)[“”]|«([^«»]*)»/g;
/** „ / “, „; “, Auslassungen und redaktionelle Einfügungen wie „[beruhen]“ trennen Teilstellen. */
const SEPARATORS = /\s+\/\s+|;\s+|\[[^\]\n]{0,40}\]|\.\.\.|…/;
/** Zeilenumbrüche und Satzgrenzen: Judges setzen wörtliche Sätze aus verschiedenen Absätzen ohne „…“ zusammen. */
const SENTENCE_BREAKS = /\n+|(?<=[.!?])\s+(?=[\p{Lu}\d])/u;

/**
 * Teilstellen einer Belegangabe: Judges setzen Anführungszeichen, stellen Hinweise wie „Artikel:“ voran, reihen
 * mehrere Stellen mit „/“, „;“ oder Auslassungen aneinander (Befund Vorprüfung 2026-11-10), fügen Wörter in eckigen
 * Klammern ein oder montieren Sätze aus verschiedenen Absätzen (Befund Kalibrierung 2026-11-10). Zitierte Spannen
 * gelten einzeln, sonst wird an diesen Trennern und an Satzgrenzen geteilt. Jeder Satz muss für sich wörtlich im
 * Material stehen; Teile unter 8 Zeichen zählen nicht. Zitate werden auf zwei Arten gelesen (`quotes`): wie bisher nur
 * lange Spannen oder paarweise (QUOTED_PAIRED).
 */
export function evidenceSegments(evidence: string, quotes: "long" | "paired" = "long"): string[] {
  const quoted =
    quotes === "long"
      ? [...evidence.matchAll(QUOTED_LONG)].map((m) => m[1]!)
      : [...evidence.matchAll(QUOTED_PAIRED)].map((m) => unescapeEvidence(m[1] ?? m[2] ?? m[3] ?? "")).filter((q) => q.length >= 8);
  const parts = quoted.length ? quoted : [evidence];
  return parts
    .flatMap((p) => p.split(SEPARATORS))
    .flatMap((p) => p.split(SENTENCE_BREAKS))
    .map(normEvidence)
    .filter((p) => p.length >= 8);
}

/** Kopf- und Endzeilen, mit denen der Runner das Material im Prompt abgrenzt (src/grading/judge.ts); nicht Teil des Materials. */
// Auch gekürzt mitzitiert, etwa „=== MATERIAL 1 ... Arbeitsergebnis: README.md ===“ (Befund Kalibrierung 2026-11-29, A7).
const MATERIAL_MARKER = /={3}\s*(?:ENDE\s+)?MATERIAL\s+\d+[^=\n]*={3}/gi;

/** JSON-Maskierung zurücknehmen, wie Judges sie aus Code oder JSON übernehmen (Befund Kalibrierung 2026-11-29). */
export function unescapeEvidence(s: string): string {
  return s.replace(/\\(["\\/])/g, "$1").replace(/\\n/g, "\n").replace(/\\t/g, "\t");
}

/**
 * Lesarten einer Belegangabe: wie angegeben und mit zurückgenommener JSON-Maskierung (falls das Material selbst
 * maskiert ist, passt die erste), jeweils ohne mitzitierte Materialmarkierungen.
 */
export function evidenceVariants(evidence: string): string[] {
  return [...new Set([evidence, unescapeEvidence(evidence)])].map((e) => e.replace(MATERIAL_MARKER, "\n"));
}

/**
 * Prüft je Belegstelle, ob sie wörtlich (normalisiert) im Material steht: zuerst als Ganzes, sonst jede ihrer
 * Teilstellen. Die Ganzprüfung erkennt auch Stellen, die die Zerlegung leert, etwa den Platzhalter
 * „[Datei fehlt im Arbeitsergebnis.]“ (Befund Kalibrierung 2026-11-29).
 */
export function evidenceCheck(vote: JudgeVoteResult, input: JudgeInput | null): { found: number; total: number } {
  const { found, total } = evidenceDetail(vote, input);
  return { found, total };
}

/** Wie evidenceCheck, zusätzlich die nicht gefundenen Belegstellen im Wortlaut des Judges. */
export function evidenceDetail(vote: JudgeVoteResult, input: JudgeInput | null): { found: number; total: number; missing: string[] } {
  if (!vote.vote || !input) return { found: 0, total: 0, missing: [] };
  const raw = input.material.map((m) => m.text).join("\n");
  const materials = [normEvidence(raw), normEvidence(dehyphenate(raw.replace(/\s+/g, " ")))];
  const evidences = [...vote.vote.criteria.map((c) => c.evidence), ...vote.vote.critical_flags.filter((f) => f.triggered).map((f) => f.evidence)];
  // Bezeichnungen aus dem Materialkopf, z. B. „Arbeitsergebnis: README.md“; Judges stellen sie dem Zitat voran.
  const labels = input.material.map((m) => normEvidence(m.label)).filter((l) => l.length > 0);
  const inMaterial = (seg: string) => materials.some((m) => m.includes(seg));
  const located = (seg: string): boolean => {
    if (inMaterial(seg)) return true;
    for (const label of labels) {
      if (!seg.startsWith(label)) continue;
      const rest = seg.slice(label.length).replace(/^[\s:=]+/, "");
      if (rest.length >= 8 && located(rest)) return true;
    }
    // Vorangestellter Hinweis wie „Artikel: …“ oder „Material 1, Maßnahme 1: …“
    const colon = seg.indexOf(": ");
    return colon > 0 && colon <= 40 && inMaterial(seg.slice(colon + 2));
  };
  const variantFound = (e: string) => {
    const whole = normEvidence(e);
    if (whole.length >= 8 && located(whole)) return true;
    const all = (segs: string[]) => segs.length > 0 && segs.every(located);
    return all(evidenceSegments(e, "paired")) || all(evidenceSegments(e, "long"));
  };
  const missing = evidences.filter((e) => !evidenceVariants(e).some(variantFound));
  return { found: evidences.length - missing.length, total: evidences.length, missing };
}

export async function runCalibration(opts: CalibrateOptions): Promise<CalibrateResult> {
  const now = opts.now ?? Date.now;
  const startMs = now();
  const stamp = iso(startMs).replace(/[:.]/g, "-");
  const runId = `calibration-${opts.mode}-${stamp}`;
  const experimentId = `exp-${runId}`;
  const outDir = join(opts.outRoot, runId);
  await mkdir(outDir, { recursive: true });
  const manifest = opts.suite.manifest;
  const pair = manifest.judges;
  const repeats = opts.mode === "vorpruefung" ? 1 : opts.config.repeats;
  const notes: string[] = [];

  const blockers: string[] = [];
  const loaded = await loadCalibrationSet(opts.suite, opts.suiteDir);
  blockers.push(...loaded.issues);
  const { selected, blockers: selBlockers } = selectItems(loaded.items, opts.mode, opts.itemIds);
  blockers.push(...selBlockers);
  if (!pair) blockers.push("Suite-Manifest nennt kein Judge-Paar");
  let worstEur: number | null = null;
  if (pair) {
    const wc = calibrationWorstCaseUsd(selected.length * repeats, pair.judges, opts.judgePrices);
    if (wc.missing.length) blockers.push(`kein Tarif für Judge ${wc.missing.join(", ")}`);
    else {
      worstEur = wc.usd * opts.fx.eur_per_usd;
      if (worstEur > opts.config.budget_eur) blockers.push(`Worst Case ${worstEur.toFixed(2)} EUR über dem Kalibrierbudget ${opts.config.budget_eur.toFixed(2)} EUR`);
    }
  }
  if (opts.mode === "vorpruefung") notes.push("Vorprüfung: eine Wiederholung; geprüft werden Format, Belege, Tokens und Kosten. Referenzvergleiche sind nur Hinweise.");
  if (opts.itemIds?.length) notes.push(`Auswahl per --items: ${opts.itemIds.join(", ")}`);
  // Judge-Faktor aus der Runner-Tabelle; ohne Eintrag der Wert der Konfiguration, sonst vorläufig 1,5
  const fallbackFactor = opts.config.tokenizer_factor ?? PROVISIONAL_TOKENIZER_FACTOR;
  const judgeTable = opts.judgeTokenizerFactors ?? JUDGE_TOKENIZER_FACTORS;
  const judgeFactor = (model: string) => judgeTokenizerFactor(model, fallbackFactor, judgeTable.factors);
  const fallbackJudges = pair ? pair.judges.filter((j) => judgeFactor(j.model).source === "fallback").map((j) => j.judge_id) : [];
  if (fallbackJudges.length && opts.config.tokenizer_factor === null) notes.push(`Tokenizerfaktor vorläufig ${PROVISIONAL_TOKENIZER_FACTOR} (${fallbackJudges.join(", ")})`);

  const judgments: CalibrationJudgment[] = [];
  const voteChecks: VoteCheck[] = [];
  const itemErrors = new Map<string, string>();
  const callMeta = new Map<string, { item_id: string; task_id: string; repeat: number; judge: JudgeConfig }>();
  let stopReason: string | null = null;
  let started = false;
  const ledger = new Ledger(join(outDir, "ledger.sqlite"));
  try {
    if (blockers.length) {
      stopReason = `nicht gestartet: ${blockers.join("; ")}`;
    } else {
      started = true;
      // Eigenes Budget der Kalibrierung, vollständig als Judgebudget (Konzept 6.1)
      ledger.ensureExperiment({
        experiment_id: experimentId,
        budget_eur: { candidate: 0, judge: opts.config.budget_eur, setup: 0, max_total: opts.config.budget_eur },
        eur_per_usd: opts.fx.eur_per_usd,
        fx_source: opts.fx.source,
      });
      const firstPrice = opts.judgePrices[pair!.judges[0]!.judge_id]!;
      const proxy = new ModelProxy({
        ledger,
        upstream: { baseUrl: opts.upstreamBaseUrl, apiKey: opts.apiKey, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
        // Jeder Judge-Zugang trägt seinen eigenen Tarif; dieser Wert ist nur der Rahmen des Proxys
        price: firstPrice,
        tokenizerFactor: fallbackFactor,
        now,
      });
      const proxyUrl = await proxy.listen();
      const deadlineMs = startMs + opts.config.max_minutes * 60_000;
      const panel = new ProxyJudgePanel({ ledger, proxy, proxyUrl, experimentId, runId, prices: opts.judgePrices, deadlineMs, tokenizerFactor: (m) => judgeFactor(m).factor, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) });
      const grader = new SuiteGrader({ runner: opts.graderRunner, scoring: manifest.scoring, judges: pair!, now });
      try {
        outer: for (const { item, task } of selected) {
          const criteria = task.criteria!;
          const semantic = criteria.filter((c) => c.check === "judge");
          const itemDir = join(outDir, "items", item.item_id);
          const workDir = join(itemDir, "work");
          let grades;
          let input: JudgeInput;
          let rubric: string;
          try {
            await mkdir(itemDir, { recursive: true });
            await cp(join(opts.suiteDir, item.artifacts), workDir, { recursive: true });
            grades = await grader.deterministicGrades({ task, suiteDir: opts.suiteDir, workDir, deadlineMs });
            input = await grader.prepare({ task, suiteDir: opts.suiteDir, workDir, deadlineMs });
            rubric = await readFile(join(opts.suiteDir, task.rubric.path), "utf8");
          } catch (e) {
            itemErrors.set(item.item_id, (e as Error).message);
            continue;
          }
          for (let r = 1; r <= repeats; r++) {
            const halted = ledger.getExperiment(experimentId)!.halted_reason;
            if (halted) {
              stopReason = `Experiment gestoppt: ${halted}`;
              break outer;
            }
            if (now() >= deadlineMs) {
              stopReason = "Höchstdauer der Kalibrierung erreicht";
              break outer;
            }
            const trialId = `${item.item_id}-r${r}`;
            const votes: JudgeVoteResult[] = [];
            for (const judge of pair!.judges) {
              const systemPrompt = await readFile(join(opts.suiteDir, judge.prompt.path), "utf8");
              const messages = buildJudgeMessages({ systemPrompt, rubric, criteria: semantic, input });
              callMeta.set(judgeTrialId(trialId, judge.judge_id), { item_id: item.item_id, task_id: task.task_id, repeat: r, judge });
              const v = await runJudge(panel, judge, { candidateTrialId: trialId, taskId: task.task_id }, messages, semantic);
              votes.push(v);
              const ev = evidenceCheck(v, input);
              voteChecks.push({
                item_id: item.item_id,
                repeat: r,
                judge_id: judge.judge_id,
                validity: v.status === "valid" ? (v.attempts > 1 ? "valid_after_retry" : "valid") : v.status,
                attempts: v.attempts,
                error: v.error,
                evidence_found: ev.found,
                evidence_total: ev.total,
              });
            }
            const result = aggregate({ criteria, grades, votes, scoring: manifest.scoring });
            const j: CalibrationJudgment = { item_id: item.item_id, task_id: task.task_id, kind: item.kind, repeat: r, votes, result };
            judgments.push(j);
            await writeFile(join(outDir, "votes.jsonl"), `${JSON.stringify(j)}\n`, { flag: "a" });
          }
        }
      } finally {
        await proxy.close();
      }
      const priceByModel = new Map(pair!.judges.map((j) => [j.model, opts.judgePrices[j.judge_id]!]));
      await reconcileWithBackoff(ledger, experimentId, { baseUrl: opts.upstreamBaseUrl, apiKey: opts.apiKey, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) }, (m) => priceByModel.get(m) ?? firstPrice, {
        ...(opts.reconcileSleep ? { sleep: opts.reconcileSleep } : {}),
        now,
      });
    }

    // Betriebszahlen je Aufruf aus dem Kostenbuch
    const calls: CallRecord[] = [];
    const attemptNo = new Map<string, number>();
    for (const row of started ? ledger.listRequests(experimentId) : []) {
      const meta = callMeta.get(row.trial_id);
      if (!meta) continue;
      const n = (attemptNo.get(row.trial_id) ?? 0) + 1;
      attemptNo.set(row.trial_id, n);
      const share = meta.judge.thinking === "off" ? null : (meta.judge.limits.max_reasoning_share ?? DEFAULT_REASONING_SHARE);
      const cap = share === null ? null : Math.max(1, Math.floor(row.max_output_tokens * share));
      calls.push({
        item_id: meta.item_id,
        task_id: meta.task_id,
        repeat: meta.repeat,
        judge_id: meta.judge.judge_id,
        model: row.model,
        request_id: row.request_id,
        attempt: n,
        status: row.status,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        reasoning_tokens: row.reasoning_tokens,
        reasoning_share: row.reasoning_tokens !== null && row.output_tokens ? row.reasoning_tokens / row.output_tokens : null,
        reasoning_cap: cap,
        reasoning_within_cap: cap === null || row.reasoning_tokens === null ? null : row.reasoning_tokens <= cap,
        reasoning_exhausted: isReasoningExhausted(row),
        cost_usd: row.cost_nano === null ? null : nanoToUsd(row.cost_nano),
        cost_source: row.cost_source,
        error: row.error,
      });
    }
    const costs = calls.map((c) => c.cost_usd);
    const costUsd = costs.some((c) => c === null) ? null : costs.reduce<number>((a, b) => a + (b ?? 0), 0);

    const references = new Map(selected.filter((i) => i.reference).map((i) => [i.item.item_id, i.reference!]));
    const criteriaByTask = new Map<string, CriterionSpec[]>(manifest.tasks.filter((t) => t.criteria).map((t) => [t.task_id, t.criteria!]));
    const groups = pair
      ? computeMetrics({ judgments, references, criteriaByTask, scoring: manifest.scoring, judgeIds: [pair.judges[0]!.judge_id, pair.judges[1]!.judge_id] })
      : [];
    if (opts.mode === "kalibrierung" && references.size === 0) notes.push("keine Referenzen, keine Abweichungsmetriken");

    const report: CalibrationReport = {
      calibration_report_version: 1,
      run_id: runId,
      mode: opts.mode,
      started,
      stop_reason: stopReason,
      created_at: iso(now()),
      runner: opts.runner,
      suite: {
        suite_id: manifest.suite_id,
        suite_version: manifest.suite_version,
        provenance: opts.suite.provenance,
        commit: opts.suite.provenance.mode === "locked" ? opts.suite.provenance.commit : (opts.suiteCommit ?? null),
      },
      pair: pair
        ? {
            pair_id: pair.pair_id,
            pair_version: pair.pair_version,
            judges: pair.judges.map((j) => ({ judge_id: j.judge_id, model: j.model, provider_order: j.provider_order ?? null, prompt_sha256: j.prompt.sha256, price: opts.judgePrices[j.judge_id] ?? null, tokenizer_factor: judgeFactor(j.model) })),
          }
        : null,
      tokenizer_table_version: judgeTable.version,
      fx: opts.fx,
      budget_eur: opts.config.budget_eur,
      repeats,
      worst_case_eur: worstEur,
      items: selected.map((i) => ({
        item_id: i.item.item_id,
        task_id: i.task.task_id,
        kind: i.item.kind,
        reference: i.reference ? (i.reference.reviewed_by ? "reviewed" : "draft") : "none",
        error: itemErrors.get(i.item.item_id) ?? null,
      })),
      groups,
      vote_checks: voteChecks,
      calls,
      totals: {
        calls: calls.length,
        cost_usd: costUsd,
        cost_eur: costUsd === null ? null : costUsd * opts.fx.eur_per_usd,
        open_requests: calls.filter((c) => c.status !== "settled").length,
      },
      notes,
    };
    await writeFile(join(outDir, "calibration.json"), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(join(outDir, "calibration.md"), renderCalibrationMarkdown(report));
    return { run_id: runId, out_dir: outDir, started, stop_reason: stopReason, report };
  } finally {
    ledger.close();
  }
}
