import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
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

/** HTTP-Status des Providers, die den Zugang selbst betreffen (Schlüssel, Guthaben, Sperre): Lauf abbrechen. */
export const PROVIDER_ACCESS_STATUSES: readonly number[] = [401, 402, 403];

export class DuplicateGenerationError extends Error {
  constructor(readonly generationId: string) {
    super(`Generation ${generationId} ist bereits gebucht`);
    this.name = "DuplicateGenerationError";
  }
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
CREATE TABLE IF NOT EXISTS requests (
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
  cost_source TEXT NOT NULL DEFAULT 'pending' CHECK (cost_source IN ('measured','calculated','pending','rejected')),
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
  started_ms INTEGER NOT NULL,
  finished_ms INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS requests_generation ON requests(generation_id) WHERE generation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS requests_trial ON requests(trial_id);
CREATE INDEX IF NOT EXISTS requests_experiment ON requests(experiment_id, role);
`;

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
    for (const [col, type] of [["history_assistant", "INTEGER"], ["history_reasoning_details", "INTEGER"], ["response_reasoning_details", "INTEGER"], ["upstream_provider", "TEXT"]] as const) {
      if (!reqCols.has(col)) this.db.exec(`ALTER TABLE requests ADD COLUMN ${col} ${type}`);
    }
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
      const t = this.getTrial(r.trial_id);
      if (!t) return { ok: false, code: "unknown_trial", message: `Trial ${r.trial_id} unbekannt` } as const;
      const e = this.getExperiment(t.experiment_id)!;
      if (e.halted_reason) return { ok: false, code: "experiment_halted", message: e.halted_reason } as const;
      if (r.now_ms >= t.deadline_ms) return { ok: false, code: "deadline", message: "Bearbeitungszeit des Trials abgelaufen" } as const;

      const used = this.db
        .prepare(
          `SELECT COUNT(*) AS n,
                  COALESCE(SUM(COALESCE(input_tokens, est_input_tokens)), 0) AS inp,
                  COALESCE(SUM(COALESCE(output_tokens, max_output_tokens)), 0) AS outp
           FROM requests WHERE trial_id = ?`,
        )
        .get(r.trial_id) as { n: number; inp: number; outp: number };
      if (used.n >= t.max_requests) {
        return { ok: false, code: "request_limit", message: `Requestlimit ${t.max_requests} erreicht` } as const;
      }
      if (used.inp + r.est_input_tokens > t.max_input_tokens) {
        return { ok: false, code: "input_limit", message: `Inputlimit ${t.max_input_tokens} würde überschritten` } as const;
      }
      if (used.outp + r.max_output_tokens > t.max_output_tokens) {
        return { ok: false, code: "output_limit", message: `Outputlimit ${t.max_output_tokens} würde überschritten` } as const;
      }

      const roleLimit = { candidate: e.candidate_limit_nano, judge: e.judge_limit_nano, setup: e.setup_limit_nano }[t.role];
      const spentRole = this.db
        .prepare(`SELECT COALESCE(SUM(${COMMITTED}), 0) AS v FROM requests WHERE experiment_id = ? AND role = ?`)
        .get(t.experiment_id, t.role) as { v: number };
      if (spentRole.v + r.reserved_nano > roleLimit) {
        return { ok: false, code: "budget_role", message: `Teilbudget ${t.role} reicht nicht für diesen Request` } as const;
      }
      const spentTotal = this.db
        .prepare(`SELECT COALESCE(SUM(${COMMITTED}), 0) AS v FROM requests WHERE experiment_id = ?`)
        .get(t.experiment_id) as { v: number };
      if (spentTotal.v + r.reserved_nano > e.total_limit_nano) {
        return { ok: false, code: "budget_total", message: "Gesamtbudget reicht nicht für diesen Request" } as const;
      }

      const request_id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO requests (request_id, experiment_id, run_id, trial_id, task_id, stage_id, role, model, status,
             est_input_tokens, max_output_tokens, reserved_nano, dropped_params, ref_input_tokens, tokenizer_factor,
             tokenizer_offset, history_assistant, history_reasoning_details, started_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          r.now_ms,
        );
      return { ok: true, request_id } as const;
    });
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
      this.db
        .prepare(
          `UPDATE requests SET status = 'settled', generation_id = COALESCE(?, generation_id),
             input_tokens = ?, output_tokens = ?, reasoning_tokens = ?, cached_input_tokens = ?,
             cost_nano = ?, cost_source = ?, input_underestimated = ?, raw_usage = ?, finished_ms = ?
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
  noteResponse(requestId: string, r: { reasoning_details: boolean | null; provider: string | null }): void {
    this.db
      .prepare("UPDATE requests SET response_reasoning_details = ?, upstream_provider = COALESCE(?, upstream_provider) WHERE request_id = ?")
      .run(r.reasoning_details === null ? null : r.reasoning_details ? 1 : 0, r.provider, requestId);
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

  listPending(experimentId: string): RequestRow[] {
    return this.db
      .prepare("SELECT * FROM requests WHERE experiment_id = ? AND status = 'pending' ORDER BY started_ms")
      .all(experimentId) as unknown as RequestRow[];
  }
}
