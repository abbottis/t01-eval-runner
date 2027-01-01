import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { EstimateGate, EstimateReason } from "./incremental-estimate.ts";
import { eurLimitToNanoUsd } from "./money.ts";
import type { CostSource, NormalizedUsage } from "./usage.ts";

/**
 * Persistentes Kostenbuch (Konzept 7.4 und 8.1). Einzige Stelle, an der Budget reserviert
 * und abgerechnet wird. `node:sqlite` bleibt hinter dieser Klasse, damit ein Wechsel auf
 * better-sqlite3 ohne Umbau möglich ist.
 *
 * Grundsätze:
 * - Eine Reservierung zählt gegen Budget und Limits, bis sie genau einmal abgerechnet ist.
 * - Offene (`pending`) Requests behalten ihren reservierten Betrag; unbekannte Kosten sind nicht null.
 * - Eine Provider-Generation-ID wird im gesamten Kostenbuch höchstens einmal gebucht.
 * - Es gibt keine Funktion, die Budgets erhöht oder nachlädt (Abnahmetest 14).
 */

export type Role = "candidate" | "judge" | "setup";
export type RequestStatus = "reserved" | "settled" | "pending";

export interface ExperimentInit {
  experiment_id: string;
  /** Teilbudgets in EUR aus dem Profil. */
  budget_eur: { candidate: number; judge: number; setup: number; max_total: number };
  eur_per_usd: number;
  fx_source: string;
}

export interface TrialInit {
  trial_id: string;
  experiment_id: string;
  run_id: string;
  task_id: string;
  role: Role;
  /** An die Zugangsdaten gebundenes Modell; der Agent kann es nicht ändern. */
  model: string;
  max_requests: number;
  max_input_tokens: number;
  max_output_tokens: number;
  /** Ende der erlaubten Bearbeitungszeit (Epoch ms). */
  deadline_ms: number;
}

export type RejectCode =
  | "experiment_halted"
  | "unknown_trial"
  | "deadline"
  | "request_limit"
  | "input_limit"
  | "output_limit"
  | "budget_role"
  | "budget_total";

export type ReserveResult = { ok: true; request_id: string } | { ok: false; code: RejectCode; message: string };

export interface ReserveInput {
  trial_id: string;
  stage_id: string | null;
  est_input_tokens: number;
  max_output_tokens: number;
  reserved_nano: number;
  now_ms: number;
  /** Vom Proxy entfernte Parameter, zur Nachvollziehbarkeit. */
  dropped_params?: string[];
  /** Referenzzählung o200k_base inkl. Aufschlag, vor dem Faktor (Kalibrierung des Tokenizer-Faktors, Konzept 7.4). */
  ref_input_tokens?: number;
  /** Für diesen Request verwendeter Tokenizer-Faktor. */
  tokenizer_factor?: number;
  /** Für diesen Request verwendeter fester Aufschlag in Token (Schätzung = Referenz × Faktor + Aufschlag). */
  tokenizer_offset?: number;
  /** Verlauf im Request (Abnahmetest 37): Assistant-Nachrichten und davon solche mit `reasoning_details`. */
  history?: { assistant: number; with_reasoning_details: number };
  /** Beide Schätzungen und ihre Teile (v0.1.3); `est_input_tokens` ist die entscheidende. */
  estimate?: EstimateDetail;
  /** Output, mit dem die Kosten reserviert wurden: max(max_tokens, Mindest-Output des Profils) (v0.1.4); fehlt = max_output_tokens. */
  reserved_output_tokens?: number;
}

/** Schätzungen eines Requests (v0.1.3, Schattenbetrieb der inkrementellen Inputschätzung). */
export interface EstimateDetail {
  /** Volle Schätzung: Referenz × Faktor + Aufschlag (Regel bis v0.1.2) */
  est_full: number;
  /** Inkrementelle Schätzung; bei Rückfall gleich der vollen */
  est_incremental: number;
  /** Welche Regel die inkrementelle Schätzung ergab */
  method: "full" | "incremental";
  reason: EstimateReason;
  base_request_id: string | null;
  base_input_tokens: number | null;
  base_output_tokens: number | null;
  new_ref_tokens: number | null;
  /** Sicherheitszuschlag in der inkrementellen Schätzung (v0.2.0: 256 bei Fortsetzung, sonst 0) */
  margin_tokens: number;
  /** Welche Schätzung über Reservierung und Inputlimit entschied */
  gate: EstimateGate;
}

export interface RequestRow {
  request_id: string;
  experiment_id: string;
  run_id: string;
  trial_id: string;
  task_id: string;
  stage_id: string | null;
  role: Role;
  model: string;
  status: RequestStatus;
  est_input_tokens: number;
  max_output_tokens: number;
  reserved_nano: number;
  generation_id: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cached_input_tokens: number | null;
  cost_nano: number | null;
  cost_source: CostSource;
  input_underestimated: number;
  reconcile_attempts: number;
  error: string | null;
  dropped_params: string | null;
  /** Referenztokens vor dem Faktor; null in Kostenbüchern vor dieser Spalte (bis 55a5075). */
  ref_input_tokens: number | null;
  /** Verwendeter Tokenizer-Faktor; null in Kostenbüchern vor dieser Spalte. */
  tokenizer_factor: number | null;
  /** Verwendeter Aufschlag in Token je Request; null in Kostenbüchern vor dieser Spalte (bis v0.1.1, entspricht 0). */
  tokenizer_offset: number | null;
  /** Assistant-Nachrichten im gesendeten Verlauf (Abnahmetest 37); null in älteren Kostenbüchern. */
  history_assistant: number | null;
  /** Davon mit nicht leerem `reasoning_details`; null in älteren Kostenbüchern. */
  history_reasoning_details: number | null;
  /** Antwort enthielt `reasoning_details` (1/0); null, solange keine Antwort ausgewertet wurde. */
  response_reasoning_details: number | null;
  /** Anbieter laut Antwort (`provider`), Beleg für die feste Route; null, wenn die Antwort keinen nennt. */
  upstream_provider: string | null;
  /** `finish_reason` der Antwort (ab v0.4.0); null in älteren Kostenbüchern oder wenn die Antwort keinen nennt. */
  finish_reason: string | null;
  /** Antwort enthielt Text außer Leerraum (1/0, ab v0.4.0); null, solange keine Antwort ausgewertet wurde. Der Text selbst wird nicht gespeichert. */
  response_has_content: number | null;
  /** Antwort enthielt mindestens einen Werkzeugaufruf (1/0, ab v0.4.0); null, solange keine Antwort ausgewertet wurde. */
  response_has_tool_call: number | null;
  /** Ab v0.1.3, sonst null: volle und inkrementelle Schätzung, Methode, Grund, Basis, Gate (siehe EstimateDetail) */
  est_full: number | null;
  est_incremental: number | null;
  estimate_method: "full" | "incremental" | null;
  estimate_reason: EstimateReason | null;
  base_request_id: string | null;
  base_input_tokens: number | null;
  base_output_tokens: number | null;
  new_ref_tokens: number | null;
  estimate_gate: EstimateGate | null;
  /** Sicherheitszuschlag in est_incremental (ab v0.2.0: 256 bei Fortsetzung, sonst 0; null = älteres Kostenbuch, Zuschlag 0) */
  margin_tokens: number | null;
  /** Nativer Input über der jeweiligen Schätzung (1/0); null bis zur Abrechnung oder ohne Schätzung */
  underestimated_full: number | null;
  underestimated_incremental: number | null;
  /** Output, mit dem die Kosten reserviert wurden (ab v0.1.4, sonst null = max_output_tokens) */
  reserved_output_tokens: number | null;
  /** Abgerechneter Output über dem gesendeten max_tokens (1/0); null bis zur Abrechnung (ab v0.1.4) */
  output_over_limit: number | null;
  started_ms: number;
  finished_ms: number | null;
}

export interface ExperimentRow {
  experiment_id: string;
  candidate_limit_nano: number;
  judge_limit_nano: number;
  setup_limit_nano: number;
  total_limit_nano: number;
  eur_per_usd: number;
  fx_source: string;
  halted_reason: string | null;
  /** `provider`: Provider hat den Zugang abgelehnt (infra_error); null: Stopp aus Kostenbuch oder Limits. Fehlt in alten Kostenbüchern. */
  halted_kind?: HaltKind | null;
}

export type HaltKind = "provider";

/**
 * Abgelehnte Reservierung (v0.1.3): Mit diesen Werten ist jede Ablehnung aus dem Kostenbuch nachrechenbar.
 * `used_input_tokens` ist der Wert, mit dem entschieden wurde (nativ, bei offenen Requests deren Schätzung);
 * `used_input_native` zählt nur abgerechnete Requests.
 */
export interface RejectionRow {
  rejection_id: number;
  experiment_id: string | null;
  run_id: string | null;
  trial_id: string;
  task_id: string | null;
  stage_id: string | null;
  role: string | null;
  code: string;
  message: string;
  est_input_tokens: number | null;
  est_full: number | null;
  est_incremental: number | null;
  estimate_method: string | null;
  estimate_reason: string | null;
  estimate_gate: string | null;
  base_request_id: string | null;
  base_input_tokens: number | null;
  base_output_tokens: number | null;
  tokenizer_factor: number | null;
  new_ref_tokens: number | null;
  /** Sicherheitszuschlag in est_incremental (ab v0.2.0; null = älteres Kostenbuch) */
  margin_tokens: number | null;
  /** Für diesen Request verlangter Outputrahmen (max_tokens nach Kappung) */
  requested_output_tokens: number | null;
  reserved_nano: number | null;
  used_requests: number | null;
  open_requests: number | null;
  used_input_tokens: number | null;
  used_input_native: number | null;
  used_output_tokens: number | null;
  max_requests: number | null;
  max_input_tokens: number | null;
  max_output_tokens: number | null;
  rejected_ms: number;
}

export interface RejectionInput {
  trial_id: string;
  stage_id: string | null;
  code: string;
  message: string;
  est_input_tokens: number | null;
  requested_output_tokens: number | null;
  reserved_nano: number | null;
  tokenizer_factor?: number | null;
  estimate?: EstimateDetail;
  now_ms: number;
}

/** HTTP-Status des Providers, die den Zugang selbst betreffen (Schlüssel, Guthaben, Sperre): Lauf abbrechen. */
export const PROVIDER_ACCESS_STATUSES: readonly number[] = [401, 402, 403];

export class DuplicateGenerationError extends Error {
  constructor(readonly generationId: string) {
    super(`Generation ${generationId} ist bereits gebucht`);
    this.name = "DuplicateGenerationError";
  }
}

/**
 * Tabelle der Requests. Als Funktion, damit ältere Kostenbücher für eine neue Kostenquelle umgebaut werden können
 * (SQLite ändert CHECK-Regeln nicht per ALTER TABLE). v0.3.0: Kostenquelle `key_residual` (Konzept 1.6, 7.4 Punkt 6).
 */
const REQUESTS_INDEXES = `CREATE UNIQUE INDEX IF NOT EXISTS requests_generation ON requests(generation_id) WHERE generation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS requests_trial ON requests(trial_id);
CREATE INDEX IF NOT EXISTS requests_experiment ON requests(experiment_id, role);
`;

function requestsTable(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  request_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  trial_id TEXT NOT NULL REFERENCES trials(trial_id),
  task_id TEXT NOT NULL,
  stage_id TEXT,
  role TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved','settled','pending')),
  est_input_tokens INTEGER NOT NULL,
  max_output_tokens INTEGER NOT NULL,
  reserved_nano INTEGER NOT NULL,
  generation_id TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  cached_input_tokens INTEGER,
  cost_nano INTEGER,
  cost_source TEXT NOT NULL DEFAULT 'pending' CHECK (cost_source IN ('measured','calculated','pending','rejected','key_residual')),
  input_underestimated INTEGER NOT NULL DEFAULT 0,
  reconcile_attempts INTEGER NOT NULL DEFAULT 0,
  raw_usage TEXT,
  error TEXT,
  dropped_params TEXT,
  ref_input_tokens INTEGER,
  tokenizer_factor REAL,
  tokenizer_offset INTEGER,
  history_assistant INTEGER,
  history_reasoning_details INTEGER,
  response_reasoning_details INTEGER,
  upstream_provider TEXT,
  finish_reason TEXT,
  response_has_content INTEGER,
  response_has_tool_call INTEGER,
  est_full INTEGER,
  est_incremental INTEGER,
  estimate_method TEXT,
  estimate_reason TEXT,
  base_request_id TEXT,
  base_input_tokens INTEGER,
  base_output_tokens INTEGER,
  new_ref_tokens INTEGER,
  estimate_gate TEXT,
  underestimated_full INTEGER,
  underestimated_incremental INTEGER,
  reserved_output_tokens INTEGER,
  output_over_limit INTEGER,
  margin_tokens INTEGER,
  started_ms INTEGER NOT NULL,
  finished_ms INTEGER
);
`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS experiments (
  experiment_id TEXT PRIMARY KEY,
  candidate_limit_nano INTEGER NOT NULL,
  judge_limit_nano INTEGER NOT NULL,
  setup_limit_nano INTEGER NOT NULL,
  total_limit_nano INTEGER NOT NULL,
  eur_per_usd REAL NOT NULL,
  fx_source TEXT NOT NULL,
  halted_reason TEXT,
  halted_kind TEXT
);
CREATE TABLE IF NOT EXISTS trials (
  trial_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL REFERENCES experiments(experiment_id),
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('candidate','judge','setup')),
  model TEXT NOT NULL,
  max_requests INTEGER NOT NULL,
  max_input_tokens INTEGER NOT NULL,
  max_output_tokens INTEGER NOT NULL,
  deadline_ms INTEGER NOT NULL
);
${requestsTable("requests")}${REQUESTS_INDEXES}CREATE TABLE IF NOT EXISTS rejections (
  rejection_id INTEGER PRIMARY KEY AUTOINCREMENT,
  experiment_id TEXT,
  run_id TEXT,
  trial_id TEXT NOT NULL,
  task_id TEXT,
  stage_id TEXT,
  role TEXT,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  est_input_tokens INTEGER,
  est_full INTEGER,
  est_incremental INTEGER,
  estimate_method TEXT,
  estimate_reason TEXT,
  estimate_gate TEXT,
  base_request_id TEXT,
  base_input_tokens INTEGER,
  base_output_tokens INTEGER,
  tokenizer_factor REAL,
  new_ref_tokens INTEGER,
  margin_tokens INTEGER,
  requested_output_tokens INTEGER,
  reserved_nano INTEGER,
  used_requests INTEGER,
  open_requests INTEGER,
  used_input_tokens INTEGER,
  used_input_native INTEGER,
  used_output_tokens INTEGER,
  max_requests INTEGER,
  max_input_tokens INTEGER,
  max_output_tokens INTEGER,
  rejected_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rejections_experiment ON rejections(experiment_id, trial_id);
`;

/** Spalten der inkrementellen Schätzung (v0.1.3); ältere Kostenbücher werden beim Öffnen ergänzt. */
const ESTIMATE_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["est_full", "INTEGER"], ["est_incremental", "INTEGER"], ["estimate_method", "TEXT"], ["estimate_reason", "TEXT"],
  ["base_request_id", "TEXT"], ["base_input_tokens", "INTEGER"], ["base_output_tokens", "INTEGER"], ["new_ref_tokens", "INTEGER"],
  ["estimate_gate", "TEXT"], ["underestimated_full", "INTEGER"], ["underestimated_incremental", "INTEGER"],
  // v0.1.4: Mindest-Output der Reservierung und Überlauf über max_tokens
  ["reserved_output_tokens", "INTEGER"], ["output_over_limit", "INTEGER"],
  // v0.2.0: Sicherheitszuschlag der Fortsetzung
  ["margin_tokens", "INTEGER"],
];

/**
 * Abbruchgrund, wenn eine Route max_tokens nicht einhält und der Trial dadurch seinen Outputrahmen überschreitet
 * (v0.1.4, Entscheidung Tobias 2026-12-08: Abbruch ohne Bewertung, gleiche Hülle für alle Modelle).
 */
/** Verbrauch und Grenzen eines Trials aus dem Kostenbuch (v0.4.0); Grundlage der Standzeile an den Werkzeugergebnissen. */
export interface TrialLimitState {
  requests: { used: number; max: number };
  input_tokens: { used: number; max: number };
  output_tokens: { used: number; max: number };
  deadline_ms: number;
}

export const OUTPUT_OVERRUN_REASON = "output_limit (Route überschritt max_tokens)";

/** Betrag, der für einen Request gegen das Budget zählt: abgerechnet, sonst reserviert. */
const COMMITTED = "COALESCE(cost_nano, reserved_nano)";

export class Ledger {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    // Kostenbücher vor halted_kind (bis 27a8975) lesbar halten
    const cols = this.db.prepare("PRAGMA table_info(experiments)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "halted_kind")) this.db.exec("ALTER TABLE experiments ADD COLUMN halted_kind TEXT");
    // Kostenbücher vor ref_input_tokens/tokenizer_factor (bis 55a5075)
    const reqCols = new Set((this.db.prepare("PRAGMA table_info(requests)").all() as Array<{ name: string }>).map((c) => c.name));
    if (!reqCols.has("ref_input_tokens")) this.db.exec("ALTER TABLE requests ADD COLUMN ref_input_tokens INTEGER");
    if (!reqCols.has("tokenizer_factor")) this.db.exec("ALTER TABLE requests ADD COLUMN tokenizer_factor REAL");
    // Kostenbücher vor tokenizer_offset (bis v0.1.1)
    if (!reqCols.has("tokenizer_offset")) this.db.exec("ALTER TABLE requests ADD COLUMN tokenizer_offset INTEGER");
    // Kostenbücher vor Verlaufs- und Anbieterspalten (bis 2411dd4)
    for (const [col, type] of [["history_assistant", "INTEGER"], ["history_reasoning_details", "INTEGER"], ["response_reasoning_details", "INTEGER"], ["upstream_provider", "TEXT"], ["finish_reason", "TEXT"], ["response_has_content", "INTEGER"], ["response_has_tool_call", "INTEGER"]] as const) {
      if (!reqCols.has(col)) this.db.exec(`ALTER TABLE requests ADD COLUMN ${col} ${type}`);
    }
    // Kostenbücher vor der inkrementellen Schätzung (bis v0.1.2); die Tabelle rejections legt SCHEMA an
    for (const [col, type] of ESTIMATE_COLUMNS) {
      if (!reqCols.has(col)) this.db.exec(`ALTER TABLE requests ADD COLUMN ${col} ${type}`);
    }
    // Tabelle rejections aus v0.1.3/v0.1.4 ohne Zuschlagsspalte
    const rejCols = new Set((this.db.prepare("PRAGMA table_info(rejections)").all() as Array<{ name: string }>).map((c) => c.name));
    if (!rejCols.has("margin_tokens")) this.db.exec("ALTER TABLE rejections ADD COLUMN margin_tokens INTEGER");
  }

  close(): void {
    this.db.close();
  }

  /** Schreibtransaktion mit Sperre; schützt auch gegen einen zweiten Prozess auf derselben Datei. */
  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Legt ein Experiment an. Ein bestehendes wird nie überschrieben, auch nicht mit höheren Grenzen. */
  ensureExperiment(e: ExperimentInit): ExperimentRow {
    const existing = this.getExperiment(e.experiment_id);
    if (existing) return existing;
    const lim = (eur: number) => eurLimitToNanoUsd(eur, e.eur_per_usd);
    this.db
      .prepare(
        `INSERT INTO experiments (experiment_id, candidate_limit_nano, judge_limit_nano, setup_limit_nano, total_limit_nano, eur_per_usd, fx_source)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.experiment_id,
        lim(e.budget_eur.candidate),
        lim(e.budget_eur.judge),
        lim(e.budget_eur.setup),
        lim(e.budget_eur.max_total),
        e.eur_per_usd,
        e.fx_source,
      );
    return this.getExperiment(e.experiment_id)!;
  }

  getExperiment(id: string): ExperimentRow | undefined {
    return this.db.prepare("SELECT * FROM experiments WHERE experiment_id = ?").get(id) as ExperimentRow | undefined;
  }

  registerTrial(t: TrialInit): void {
    this.db
      .prepare(
        `INSERT INTO trials (trial_id, experiment_id, run_id, task_id, role, model, max_requests, max_input_tokens, max_output_tokens, deadline_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(t.trial_id, t.experiment_id, t.run_id, t.task_id, t.role, t.model, t.max_requests, t.max_input_tokens, t.max_output_tokens, t.deadline_ms);
  }

  getTrial(id: string): TrialInit | undefined {
    return this.db.prepare("SELECT * FROM trials WHERE trial_id = ?").get(id) as TrialInit | undefined;
  }

  /** Verbleibende Output-Tokens des Trials (für die Durchsetzung von max_tokens im Proxy). */
  remainingOutputTokens(trialId: string): number {
    const t = this.getTrial(trialId);
    if (!t) return 0;
    const used = this.db
      .prepare(`SELECT COALESCE(SUM(COALESCE(output_tokens, max_output_tokens)), 0) AS v FROM requests WHERE trial_id = ?`)
      .get(trialId) as { v: number };
    return Math.max(0, t.max_output_tokens - used.v);
  }

  /**
   * Prüft alle Grenzen und reserviert atomar (Konzept 7.4 Punkte 1–4, Abnahmetests 3 und 5).
   * Jeder Versuch zählt als Request, auch wenn er später scheitert.
   */
  reserve(r: ReserveInput): ReserveResult {
    return this.tx(() => {
      // Jede Ablehnung mit allen Entscheidungswerten in `rejections` (v0.1.3), innerhalb derselben Transaktion
      const reject = (code: RejectCode, message: string) => {
        this.insertRejection({
          trial_id: r.trial_id, stage_id: r.stage_id, code, message, est_input_tokens: r.est_input_tokens,
          requested_output_tokens: r.max_output_tokens, reserved_nano: r.reserved_nano, tokenizer_factor: r.tokenizer_factor ?? null,
          ...(r.estimate ? { estimate: r.estimate } : {}), now_ms: r.now_ms,
        });
        return { ok: false, code, message } as const;
      };
      const t = this.getTrial(r.trial_id);
      if (!t) return reject("unknown_trial", `Trial ${r.trial_id} unbekannt`);
      const e = this.getExperiment(t.experiment_id)!;
      if (e.halted_reason) return reject("experiment_halted", e.halted_reason);
      if (r.now_ms >= t.deadline_ms) return reject("deadline", "Bearbeitungszeit des Trials abgelaufen");

      const used = this.trialUsage(r.trial_id);
      if (used.n >= t.max_requests) {
        return reject("request_limit", `Requestlimit ${t.max_requests} erreicht`);
      }
      if (used.inp + r.est_input_tokens > t.max_input_tokens) {
        return reject("input_limit", `Inputlimit ${t.max_input_tokens} würde überschritten`);
      }
      if (used.outp + r.max_output_tokens > t.max_output_tokens) {
        return reject("output_limit", `Outputlimit ${t.max_output_tokens} würde überschritten`);
      }

      const roleLimit = { candidate: e.candidate_limit_nano, judge: e.judge_limit_nano, setup: e.setup_limit_nano }[t.role];
      const spentRole = this.db
        .prepare(`SELECT COALESCE(SUM(${COMMITTED}), 0) AS v FROM requests WHERE experiment_id = ? AND role = ?`)
        .get(t.experiment_id, t.role) as { v: number };
      if (spentRole.v + r.reserved_nano > roleLimit) {
        return reject("budget_role", `Teilbudget ${t.role} reicht nicht für diesen Request`);
      }
      const spentTotal = this.db
        .prepare(`SELECT COALESCE(SUM(${COMMITTED}), 0) AS v FROM requests WHERE experiment_id = ?`)
        .get(t.experiment_id) as { v: number };
      if (spentTotal.v + r.reserved_nano > e.total_limit_nano) {
        return reject("budget_total", "Gesamtbudget reicht nicht für diesen Request");
      }

      const request_id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO requests (request_id, experiment_id, run_id, trial_id, task_id, stage_id, role, model, status,
             est_input_tokens, max_output_tokens, reserved_nano, dropped_params, ref_input_tokens, tokenizer_factor,
             tokenizer_offset, history_assistant, history_reasoning_details,
             est_full, est_incremental, estimate_method, estimate_reason, base_request_id, base_input_tokens, base_output_tokens,
             new_ref_tokens, estimate_gate, reserved_output_tokens, margin_tokens, started_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          request_id,
          t.experiment_id,
          t.run_id,
          t.trial_id,
          t.task_id,
          r.stage_id,
          t.role,
          t.model,
          r.est_input_tokens,
          r.max_output_tokens,
          r.reserved_nano,
          r.dropped_params?.length ? JSON.stringify(r.dropped_params) : null,
          r.ref_input_tokens ?? null,
          r.tokenizer_factor ?? null,
          r.tokenizer_offset ?? null,
          r.history?.assistant ?? null,
          r.history?.with_reasoning_details ?? null,
          r.estimate?.est_full ?? null,
          r.estimate?.est_incremental ?? null,
          r.estimate?.method ?? null,
          r.estimate?.reason ?? null,
          r.estimate?.base_request_id ?? null,
          r.estimate?.base_input_tokens ?? null,
          r.estimate?.base_output_tokens ?? null,
          r.estimate?.new_ref_tokens ?? null,
          r.estimate?.gate ?? null,
          r.reserved_output_tokens ?? null,
          r.estimate?.margin_tokens ?? null,
          r.now_ms,
        );
      return { ok: true, request_id } as const;
    });
  }

  /** Stand des Trials, mit dem `reserve` entscheidet: Requests, Input (nativ, sonst Schätzung), Output (nativ, sonst Rahmen). */
  private trialUsage(trialId: string): { n: number; inp: number; outp: number; native_inp: number; open: number } {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(COALESCE(input_tokens, est_input_tokens)), 0) AS inp,
                COALESCE(SUM(COALESCE(output_tokens, max_output_tokens)), 0) AS outp,
                COALESCE(SUM(CASE WHEN status = 'settled' THEN input_tokens ELSE 0 END), 0) AS native_inp,
                COALESCE(SUM(CASE WHEN status = 'settled' THEN 0 ELSE 1 END), 0) AS open
         FROM requests WHERE trial_id = ?`,
      )
      .get(trialId) as { n: number; inp: number; outp: number; native_inp: number; open: number };
  }

  private insertRejection(x: RejectionInput): void {
    const t = this.getTrial(x.trial_id);
    const u = t ? this.trialUsage(x.trial_id) : null;
    const est = x.estimate;
    this.db
      .prepare(
        `INSERT INTO rejections (experiment_id, run_id, trial_id, task_id, stage_id, role, code, message, est_input_tokens, est_full,
           est_incremental, estimate_method, estimate_reason, estimate_gate, base_request_id, base_input_tokens, base_output_tokens, tokenizer_factor,
           new_ref_tokens, margin_tokens, requested_output_tokens, reserved_nano, used_requests, open_requests, used_input_tokens, used_input_native, used_output_tokens,
           max_requests, max_input_tokens, max_output_tokens, rejected_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t?.experiment_id ?? null, t?.run_id ?? null, x.trial_id, t?.task_id ?? null, x.stage_id, t?.role ?? null, x.code, x.message,
        x.est_input_tokens, est?.est_full ?? null, est?.est_incremental ?? null, est?.method ?? null, est?.reason ?? null, est?.gate ?? null,
        est?.base_request_id ?? null, est?.base_input_tokens ?? null, est?.base_output_tokens ?? null, x.tokenizer_factor ?? null, est?.new_ref_tokens ?? null, est?.margin_tokens ?? null, x.requested_output_tokens, x.reserved_nano,
        u?.n ?? null, u?.open ?? null, u?.inp ?? null, u?.native_inp ?? null, u?.outp ?? null,
        t?.max_requests ?? null, t?.max_input_tokens ?? null, t?.max_output_tokens ?? null, x.now_ms,
      );
  }

  /**
   * Abgerechneter Output des Trials über seinem Outputrahmen (v0.1.4): nur möglich, wenn eine Route max_tokens nicht
   * einhält. null, solange der Rahmen eingehalten ist. Offene Requests zählen mit ihrem max_tokens.
   */
  trialOutputOverrun(trialId: string): { used: number; max: number } | null {
    const t = this.getTrial(trialId);
    if (!t) return null;
    const used = this.trialUsage(trialId).outp;
    return used > t.max_output_tokens ? { used, max: t.max_output_tokens } : null;
  }

  /** Ablehnung außerhalb von `reserve` (Proxy: Outputrahmen schon vor der Reservierung ausgeschöpft). */
  recordRejection(x: RejectionInput): void {
    this.tx(() => this.insertRejection(x));
  }

  listRejections(experimentId: string): RejectionRow[] {
    return this.db
      .prepare("SELECT * FROM rejections WHERE experiment_id = ? ORDER BY rejected_ms, rejection_id")
      .all(experimentId) as unknown as RejectionRow[];
  }

  /**
   * Ersetzt die Reservierung genau einmal durch tatsächliche Usage und Kosten (Konzept 7.4 Punkt 5).
   * Gibt false zurück, wenn der Request bereits abgerechnet war (doppelte Buchung wird ignoriert).
   * Liegt der native Input über der Schätzung oder die Abrechnung über der Reservierung, wird das Experiment
   * vor weiteren Calls gestoppt.
   */
  settle(
    requestId: string,
    s: { usage: NormalizedUsage; cost_nano: number; cost_source: Exclude<CostSource, "pending">; generation_id: string | null; raw_usage: unknown; now_ms: number },
  ): boolean {
    return this.tx(() => {
      const row = this.getRequest(requestId);
      if (!row || row.status === "settled") return false;
      if (s.generation_id) this.assertGenerationFree(s.generation_id, requestId);
      const under = s.usage.input_tokens > row.est_input_tokens ? 1 : 0;
      // Beide Regeln protokollieren (v0.1.3); den Stopp löst nur die entscheidende Schätzung (est_input_tokens) aus
      const underFull = row.est_full === null ? null : s.usage.input_tokens > row.est_full ? 1 : 0;
      const underIncr = row.est_incremental === null ? null : s.usage.input_tokens > row.est_incremental ? 1 : 0;
      this.db
        .prepare(
          `UPDATE requests SET status = 'settled', generation_id = COALESCE(?, generation_id),
             input_tokens = ?, output_tokens = ?, reasoning_tokens = ?, cached_input_tokens = ?,
             cost_nano = ?, cost_source = ?, input_underestimated = ?, raw_usage = ?, finished_ms = ?,
             underestimated_full = ?, underestimated_incremental = ?, output_over_limit = ?
           WHERE request_id = ? AND status IN ('reserved','pending')`,
        )
        .run(
          s.generation_id,
          s.usage.input_tokens,
          s.usage.output_tokens,
          s.usage.reasoning_tokens,
          s.usage.cached_input_tokens,
          s.cost_nano,
          s.cost_source,
          under,
          JSON.stringify(s.raw_usage ?? null),
          s.now_ms,
          underFull,
          underIncr,
          s.usage.output_tokens > row.max_output_tokens ? 1 : 0,
          requestId,
        );
      if (under) {
        this.db
          .prepare("UPDATE experiments SET halted_reason = COALESCE(halted_reason, ?) WHERE experiment_id = ?")
          .run(
            `Inputschätzung unterschritten (Request ${requestId}: geschätzt ${row.est_input_tokens}, nativ ${s.usage.input_tokens}); Profil vor weiteren Calls prüfen`,
            row.experiment_id,
          );
      }
      // Abgerechnet teurer als reserviert: Die Route war teurer als der geplante Tarif (Befund 2026-11-08,
      // Endpunktpreise bis Faktor 12). Budgetgrenze und Startregel wären zu optimistisch, daher Stopp.
      if (s.cost_nano > row.reserved_nano) {
        this.db
          .prepare("UPDATE experiments SET halted_reason = COALESCE(halted_reason, ?) WHERE experiment_id = ?")
          .run(
            `Kosten über Reservierung (Request ${requestId}: reserviert ${row.reserved_nano} nUSD, abgerechnet ${s.cost_nano} nUSD); Route oder Tarif vor weiteren Calls prüfen`,
            row.experiment_id,
          );
      }
      return true;
    });
  }

  /** Request ohne Usage: Reservierung bleibt bestehen, bis eine Schlussabrechnung vorliegt. */
  /**
   * Antwortmerkmale ohne Inhalt (Abnahmetest 37, feste Route): ob die Antwort `reasoning_details` trug und welcher
   * Anbieter sie geliefert hat. Unabhängig von der Abrechnung, auch für offene Requests.
   */
  noteResponse(
    requestId: string,
    r: { reasoning_details: boolean | null; provider: string | null; finish_reason?: string | null; has_content?: boolean | null; has_tool_call?: boolean | null },
  ): void {
    const bit = (v: boolean | null | undefined) => (v === null || v === undefined ? null : v ? 1 : 0);
    this.db
      .prepare(
        `UPDATE requests SET response_reasoning_details = ?, upstream_provider = COALESCE(?, upstream_provider),
           finish_reason = ?, response_has_content = ?, response_has_tool_call = ? WHERE request_id = ?`,
      )
      .run(bit(r.reasoning_details), r.provider, r.finish_reason ?? null, bit(r.has_content), bit(r.has_tool_call), requestId);
  }

  /**
   * Letzter Request eines Trials mit den Antwortmerkmalen (v0.4.0): Daraus leitet der n8n-Adapter ab, an welcher Stufe
   * ein Ablauf ohne verwertbaren Inhalt endete (Konzept 4.1 A1 „Stufe ohne Inhalt“). null ohne Request.
   */
  lastResponse(trialId: string): Pick<RequestRow, "request_id" | "stage_id" | "status" | "finish_reason" | "response_has_content" | "response_has_tool_call"> | null {
    const row = this.db
      .prepare("SELECT request_id, stage_id, status, finish_reason, response_has_content, response_has_tool_call FROM requests WHERE trial_id = ? ORDER BY started_ms DESC, rowid DESC LIMIT 1")
      .get(trialId) as Pick<RequestRow, "request_id" | "stage_id" | "status" | "finish_reason" | "response_has_content" | "response_has_tool_call"> | undefined;
    return row ?? null;
  }

  /**
   * Stand eines Trials gegen seine Grenzen, mit denselben Werten, mit denen `reserve` entscheidet (v0.4.0, Konzept 7.2
   * „Limits sind den Kandidaten bekannt“): Requests, Input (nativ, sonst Schätzung), Output (nativ, sonst Rahmen).
   */
  trialLimitState(trialId: string): TrialLimitState | null {
    const t = this.getTrial(trialId);
    if (!t) return null;
    const u = this.trialUsage(trialId);
    return {
      requests: { used: u.n, max: t.max_requests },
      input_tokens: { used: u.inp, max: t.max_input_tokens },
      output_tokens: { used: u.outp, max: t.max_output_tokens },
      deadline_ms: t.deadline_ms,
    };
  }

  markPending(requestId: string, p: { generation_id: string | null; error: string; now_ms: number }): void {
    this.tx(() => {
      if (p.generation_id) this.assertGenerationFree(p.generation_id, requestId);
      this.db
        .prepare(
          `UPDATE requests SET status = 'pending', generation_id = COALESCE(?, generation_id), error = ?, finished_ms = ?
           WHERE request_id = ? AND status = 'reserved'`,
        )
        .run(p.generation_id, p.error, p.now_ms, requestId);
    });
  }

  /**
   * Provider weist den Zugang ab (401/402/403): Das Experiment stoppt vor weiteren Calls, die laufende Arbeit
   * gilt als infra_error. Ohne Generation-ID hat der Provider nichts erzeugt; die Reservierung wird mit 0
   * abgeschlossen (Quelle `rejected`), statt als unbekannte Kosten offen zu bleiben. Mit Generation-ID bleibt
   * der Request offen wie jeder andere ohne Usage.
   */
  rejectByProvider(requestId: string, p: { status: number; message: string; generation_id: string | null; now_ms: number; kind?: "access" | "route" }): void {
    this.tx(() => {
      const row = this.getRequest(requestId);
      if (!row || row.status === "settled") return;
      const error = `HTTP ${p.status}: ${p.message}`;
      if (p.generation_id) {
        this.assertGenerationFree(p.generation_id, requestId);
        this.db
          .prepare("UPDATE requests SET status = 'pending', generation_id = ?, error = ?, finished_ms = ? WHERE request_id = ? AND status = 'reserved'")
          .run(p.generation_id, error, p.now_ms, requestId);
      } else {
        this.db
          .prepare(
            `UPDATE requests SET status = 'settled', input_tokens = 0, output_tokens = 0, reasoning_tokens = 0, cached_input_tokens = 0,
               cost_nano = 0, cost_source = 'rejected', error = ?, finished_ms = ?
             WHERE request_id = ? AND status IN ('reserved','pending')`,
          )
          .run(error, p.now_ms, requestId);
      }
      this.db
        .prepare(
          `UPDATE experiments SET halted_kind = CASE WHEN halted_reason IS NULL THEN 'provider' ELSE halted_kind END,
             halted_reason = COALESCE(halted_reason, ?) WHERE experiment_id = ?`,
        )
        .run(
          p.kind === "route"
            ? `Kein Endpunkt auf der Route (${error}); provider_order und Kontoeinstellungen bei OpenRouter prüfen`
            : `Provider lehnt Zugang ab (${error}); Schlüssel und Guthaben prüfen`,
          row.experiment_id,
        );
    });
  }

  noteReconcileAttempt(requestId: string): void {
    this.db.prepare("UPDATE requests SET reconcile_attempts = reconcile_attempts + 1 WHERE request_id = ?").run(requestId);
  }

  private assertGenerationFree(generationId: string, requestId: string): void {
    const other = this.db
      .prepare("SELECT request_id FROM requests WHERE generation_id = ? AND request_id <> ?")
      .get(generationId, requestId) as { request_id: string } | undefined;
    if (other) throw new DuplicateGenerationError(generationId);
  }

  listExperimentIds(): string[] {
    return (this.db.prepare("SELECT experiment_id FROM experiments ORDER BY experiment_id").all() as Array<{ experiment_id: string }>).map((r) => r.experiment_id);
  }

  getRequest(id: string): RequestRow | undefined {
    return this.db.prepare("SELECT * FROM requests WHERE request_id = ?").get(id) as RequestRow | undefined;
  }

  listRequests(experimentId: string): RequestRow[] {
    return this.db
      .prepare("SELECT * FROM requests WHERE experiment_id = ? ORDER BY started_ms, request_id")
      .all(experimentId) as unknown as RequestRow[];
  }

  listTrials(experimentId: string): TrialInit[] {
    return this.db.prepare("SELECT * FROM trials WHERE experiment_id = ? ORDER BY trial_id").all(experimentId) as unknown as TrialInit[];
  }

  /** Neueste Aktivität im Experiment (Ende oder Start eines Requests), Epoch ms; null ohne Requests. */
  lastActivityMs(experimentId: string): number | null {
    const r = this.db
      .prepare("SELECT MAX(COALESCE(finished_ms, started_ms)) AS t FROM requests WHERE experiment_id = ?")
      .get(experimentId) as { t: number | null } | undefined;
    return r?.t ?? null;
  }

  /**
   * Konsistente Sicherung in eine einzelne Datei (`VACUUM INTO`, schließt den WAL-Inhalt ein).
   * Überschreibt keine bestehende Datei.
   */
  backupTo(path: string): void {
    this.db.prepare("VACUUM INTO ?").run(path);
  }

  /**
   * Schlussabrechnung offener Requests über den Restverbrauch eines exklusiven Keys (v0.3.0, Konzept 1.6, 7.4 Punkt 6).
   * Jeder genannte Request muss noch offen sein; sonst bleibt alles unverändert. Tokens bleiben unbekannt (null),
   * Kostenquelle `key_residual`. Die Rechnung selbst liegt in `key-settlement.ts`.
   */
  settleByKeyResidual(allocations: ReadonlyArray<{ request_id: string; cost_nano: number }>, p: { note: string; now_ms: number }): void {
    this.ensureKeyResidualSource();
    this.tx(() => {
      const upd = this.db.prepare(
        `UPDATE requests SET status = 'settled', cost_nano = ?, cost_source = 'key_residual',
           error = CASE WHEN error IS NULL OR error = '' THEN ? ELSE error || '; ' || ? END,
           finished_ms = COALESCE(finished_ms, ?)
         WHERE request_id = ? AND status IN ('reserved','pending')`,
      );
      for (const a of allocations) {
        if (!Number.isInteger(a.cost_nano) || a.cost_nano < 0) throw new Error(`ungültiger Betrag für ${a.request_id}`);
        const r = upd.run(a.cost_nano, p.note, p.note, p.now_ms, a.request_id);
        if (Number(r.changes) !== 1) throw new Error(`Request ${a.request_id} ist nicht offen; keine Schlussabrechnung gebucht`);
      }
    });
  }

  /**
   * Ältere Kostenbücher (bis v0.2.0) erlauben die Kostenquelle `key_residual` nicht. Umbau der Tabelle nach dem
   * SQLite-Verfahren (neue Tabelle, Daten kopieren, alte ersetzen, Indizes neu) in einer Transaktion; Spalten und
   * Inhalte bleiben gleich. Nur beim ersten Bedarf, nicht beim Öffnen.
   */
  private ensureKeyResidualSource(): void {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'requests'").get() as { sql: string } | undefined;
    if (!row || row.sql.includes("'key_residual'")) return;
    const cols = (this.db.prepare("PRAGMA table_info(requests)").all() as Array<{ name: string }>).map((c) => c.name);
    this.tx(() => {
      this.db.exec("DROP TABLE IF EXISTS requests_v030");
      this.db.exec(requestsTable("requests_v030"));
      const target = new Set((this.db.prepare("PRAGMA table_info(requests_v030)").all() as Array<{ name: string }>).map((c) => c.name));
      const missing = cols.filter((c) => !target.has(c));
      if (missing.length) throw new Error(`Umbau der Tabelle requests: unbekannte Spalten ${missing.join(", ")}`);
      const list = cols.map((c) => `"${c}"`).join(", ");
      this.db.exec(`INSERT INTO requests_v030 (${list}) SELECT ${list} FROM requests`);
      const before = (this.db.prepare("SELECT COUNT(*) AS n FROM requests").get() as { n: number }).n;
      const after = (this.db.prepare("SELECT COUNT(*) AS n FROM requests_v030").get() as { n: number }).n;
      if (before !== after) throw new Error(`Umbau der Tabelle requests: ${before} Zeilen, kopiert ${after}`);
      this.db.exec("DROP TABLE requests");
      this.db.exec("ALTER TABLE requests_v030 RENAME TO requests");
      this.db.exec(REQUESTS_INDEXES);
    });
  }

  listPending(experimentId: string): RequestRow[] {
    return this.db
      .prepare("SELECT * FROM requests WHERE experiment_id = ? AND status = 'pending' ORDER BY started_ms")
      .all(experimentId) as unknown as RequestRow[];
  }
}
