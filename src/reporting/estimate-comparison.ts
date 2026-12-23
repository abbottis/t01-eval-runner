import { FALLBACK_REASONS, type EstimateReason } from "../accounting/incremental-estimate.ts";
import type { RejectionRow, RequestRow, TrialInit } from "../accounting/ledger.ts";
import { deNumber } from "./charts.ts";

/**
 * Schätzvergleich (ab v0.1.3; ab v0.2.0 entscheidet die inkrementelle, die volle ist Diagnose): volle gegen inkrementelle Inputschätzung, je Modell und Rolle, nur aus
 * dem Kostenbuch. Dieselben Zahlen speisen den Betreiberteil des Berichts und `npm run estimate-report`.
 * Außerdem wird jede Limitentscheidung (zugelassene und abgelehnte Reservierungen) aus den gespeicherten Werten
 * nachgerechnet (Abnahme Schritt 2, Kriterium 4).
 */

export interface RuleStats {
  /** Abgerechnete Requests mit nativem Input und dieser Schätzung */
  settled: number;
  /** Nativer Input über der Schätzung */
  underestimated: number;
  /** Reserve = Schätzung − nativ */
  reserve_median: number | null;
  reserve_min: number | null;
  /** Schätzung / nativ, Median (nur nativ > 0) */
  ratio_median: number | null;
}

export interface ModelComparison {
  model: string;
  role: string;
  requests: number;
  /** Requests mit beiden Schätzungen (Kostenbücher ab v0.1.3) */
  with_estimates: number;
  method_counts: { full: number; incremental: number };
  /** Rückfallgründe auf die volle Schätzung */
  fallback_reasons: Partial<Record<EstimateReason, number>>;
  gates: string[];
  full: RuleStats;
  incremental: RuleStats;
  /** Nur Fortsetzungen: hier unterscheiden sich die beiden Regeln */
  incremental_continuations: RuleStats;
  full_on_continuations: RuleStats;
}

export interface RejectionView {
  rejection_id: number;
  trial_id: string;
  task_id: string | null;
  stage_id: string | null;
  role: string | null;
  code: string;
  gate: string | null;
  est_input_tokens: number | null;
  est_full: number | null;
  est_incremental: number | null;
  estimate_reason: string | null;
  used_input_tokens: number | null;
  used_input_native: number | null;
  max_input_tokens: number | null;
  /** Hätte die jeweils andere Regel an dieser Stelle den Inputcheck bestanden? null = nicht anwendbar */
  other_rule: "zugelassen" | "abgelehnt" | null;
}

export interface DecisionCheck {
  kind: "request" | "rejection";
  id: string;
  trial_id: string;
  /** ok: nachgerechnet und gleich; failed: Abweichung; undetermined: nicht prüfbar (z. B. Vorgänger damals noch offen) */
  result: "ok" | "failed" | "undetermined";
  problems: string[];
}

export interface EstimateComparison {
  /** false: Kostenbuch vor v0.1.3, keine inkrementelle Schätzung protokolliert */
  available: boolean;
  models: ModelComparison[];
  rejections: RejectionView[];
  checks: { total: number; ok: number; failed: number; undetermined: number; failures: DecisionCheck[]; undetermined_items: DecisionCheck[] };
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

function ruleStats(rows: RequestRow[], est: (r: RequestRow) => number | null): RuleStats {
  const pairs = rows
    .filter((r) => r.status === "settled" && r.input_tokens !== null && r.cost_source !== "rejected")
    .map((r) => [est(r), r.input_tokens!] as const)
    .filter((p): p is readonly [number, number] => p[0] !== null);
  const reserves = pairs.map(([e, n]) => e - n);
  return {
    settled: pairs.length,
    underestimated: pairs.filter(([e, n]) => n > e).length,
    reserve_median: median(reserves),
    reserve_min: reserves.length ? Math.min(...reserves) : null,
    ratio_median: median(pairs.filter(([, n]) => n > 0).map(([e, n]) => e / n)),
  };
}

export function compareModels(requests: RequestRow[]): ModelComparison[] {
  const groups = new Map<string, RequestRow[]>();
  for (const r of requests) {
    const k = `${r.role}\u0000${r.model}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.entries()]
    .map(([, rows]) => {
      const withEst = rows.filter((r) => r.est_full !== null && r.est_incremental !== null);
      const cont = withEst.filter((r) => r.estimate_method === "incremental");
      const reasons: Partial<Record<EstimateReason, number>> = {};
      for (const r of withEst) if (r.estimate_reason && r.estimate_reason !== "continuation") reasons[r.estimate_reason] = (reasons[r.estimate_reason] ?? 0) + 1;
      return {
        model: rows[0]!.model,
        role: rows[0]!.role,
        requests: rows.length,
        with_estimates: withEst.length,
        method_counts: { full: withEst.length - cont.length, incremental: cont.length },
        fallback_reasons: reasons,
        gates: [...new Set(withEst.map((r) => r.estimate_gate ?? "full"))].sort(),
        full: ruleStats(withEst, (r) => r.est_full),
        incremental: ruleStats(withEst, (r) => r.est_incremental),
        incremental_continuations: ruleStats(cont, (r) => r.est_incremental),
        full_on_continuations: ruleStats(cont, (r) => r.est_full),
      };
    })
    .sort((a, b) => (a.role === b.role ? a.model.localeCompare(b.model) : a.role === "candidate" ? -1 : b.role === "candidate" ? 1 : a.role.localeCompare(b.role)));
}

/** Decisive estimate laut Gate */
const decisive = (gate: string | null, full: number | null, incr: number | null) => (gate === "incremental" ? incr : full);

function rejectionView(x: RejectionRow): RejectionView {
  let other: RejectionView["other_rule"] = null;
  if (x.code === "input_limit" && x.used_input_tokens !== null && x.max_input_tokens !== null && x.est_full !== null && x.est_incremental !== null) {
    const o = x.estimate_gate === "incremental" ? x.est_full : x.est_incremental;
    other = x.used_input_tokens + o > x.max_input_tokens ? "abgelehnt" : "zugelassen";
  }
  return {
    rejection_id: x.rejection_id,
    trial_id: x.trial_id,
    task_id: x.task_id,
    stage_id: x.stage_id,
    role: x.role,
    code: x.code,
    gate: x.estimate_gate,
    est_input_tokens: x.est_input_tokens,
    est_full: x.est_full,
    est_incremental: x.est_incremental,
    estimate_reason: x.estimate_reason,
    used_input_tokens: x.used_input_tokens,
    used_input_native: x.used_input_native,
    max_input_tokens: x.max_input_tokens,
    other_rule: other,
  };
}

/** Prüft die gespeicherten Schätzungen eines Requests gegen ihre Teile und die Basiswerte im Kostenbuch. */
function estimateProblems(
  r: { est_input_tokens: number | null; est_full: number | null; est_incremental: number | null; estimate_method: string | null; estimate_gate: string | null; margin_tokens: number | null; base_request_id: string | null; base_input_tokens: number | null; base_output_tokens: number | null; new_ref_tokens: number | null; tokenizer_factor: number | null; trial_id: string; stage_id: string | null },
  byId: Map<string, RequestRow>,
  full: { ref: number | null; offset: number | null } | null,
): string[] {
  const p: string[] = [];
  if (r.est_full === null || r.est_incremental === null) return p;
  if (full && full.ref !== null && r.tokenizer_factor !== null) {
    const f = Math.ceil(full.ref * r.tokenizer_factor + (full.offset ?? 0));
    if (f !== r.est_full) p.push(`volle Schätzung ${r.est_full} ≠ ⌈${full.ref} × ${r.tokenizer_factor} + ${full.offset ?? 0}⌉ = ${f}`);
  }
  if (r.estimate_method === "incremental") {
    const base = r.base_request_id ? byId.get(r.base_request_id) : undefined;
    if (!base) p.push(`Basisrequest ${r.base_request_id} fehlt`);
    else {
      if (base.trial_id !== r.trial_id || base.stage_id !== r.stage_id) p.push("Basisrequest aus anderer Unterhaltung");
      if (base.input_tokens !== r.base_input_tokens || base.output_tokens !== r.base_output_tokens) p.push(`Basiswerte ${r.base_input_tokens}/${r.base_output_tokens} ≠ Kostenbuch ${base.input_tokens}/${base.output_tokens}`);
    }
    if (r.new_ref_tokens === null || r.tokenizer_factor === null || r.base_input_tokens === null || r.base_output_tokens === null) p.push("Teilwerte der inkrementellen Schätzung fehlen");
    else {
      // Zuschlag ab v0.2.0 (älteres Kostenbuch: null = 0)
      const m = r.margin_tokens ?? 0;
      const i = r.base_input_tokens + r.base_output_tokens + Math.ceil(r.new_ref_tokens * r.tokenizer_factor) + m;
      if (i !== r.est_incremental) p.push(`inkrementelle Schätzung ${r.est_incremental} ≠ ${r.base_input_tokens} + ${r.base_output_tokens} + ⌈${r.new_ref_tokens} × ${r.tokenizer_factor}⌉ + ${m} = ${i}`);
    }
  } else {
    if (r.est_incremental !== r.est_full) p.push("Rückfall, aber inkrementelle ≠ volle Schätzung");
    if ((r.margin_tokens ?? 0) !== 0) p.push("Rückfall mit Zuschlag");
  }
  const d = decisive(r.estimate_gate, r.est_full, r.est_incremental);
  if (r.est_input_tokens !== d) p.push(`entscheidende Schätzung ${r.est_input_tokens} ≠ ${r.estimate_gate ?? "full"}-Schätzung ${d}`);
  return p;
}

export function verifyDecisions(requests: RequestRow[], rejections: RejectionRow[], trials: TrialInit[]): DecisionCheck[] {
  const byId = new Map(requests.map((r) => [r.request_id, r]));
  const trialById = new Map(trials.map((t) => [t.trial_id, t]));
  const checks: DecisionCheck[] = [];
  const earlier = (trialId: string, before: number, inclusive: boolean, self?: string) =>
    requests.filter((q) => q.trial_id === trialId && q.request_id !== self && (inclusive ? q.started_ms <= before : q.started_ms < before));
  const usedInput = (rows: RequestRow[]) => rows.reduce((s, q) => s + (q.input_tokens ?? q.est_input_tokens), 0);
  // Ein Vorgänger, der erst nach dem Zeitpunkt abgerechnet wurde, ging damals mit seiner Schätzung ein
  const lateSettled = (rows: RequestRow[], at: number) => rows.some((q) => q.status !== "settled" || (q.finished_ms !== null && q.finished_ms > at));

  for (const r of requests) {
    if (r.est_full === null) continue;
    const problems = estimateProblems(r, byId, { ref: r.ref_input_tokens, offset: r.tokenizer_offset });
    if (r.status === "settled" && r.input_tokens !== null && r.cost_source !== "rejected") {
      if (r.input_underestimated !== (r.input_tokens > r.est_input_tokens ? 1 : 0)) problems.push("Stoppkennzeichen passt nicht zur entscheidenden Schätzung");
      if (r.underestimated_full !== null && r.underestimated_full !== (r.input_tokens > r.est_full ? 1 : 0)) problems.push("underestimated_full falsch");
      if (r.underestimated_incremental !== null && r.est_incremental !== null && r.underestimated_incremental !== (r.input_tokens > r.est_incremental ? 1 : 0)) problems.push("underestimated_incremental falsch");
    }
    let result: DecisionCheck["result"] = problems.length ? "failed" : "ok";
    const t = trialById.get(r.trial_id);
    if (t && !problems.length) {
      const prior = earlier(r.trial_id, r.started_ms, false, r.request_id);
      if (usedInput(prior) + r.est_input_tokens > t.max_input_tokens) {
        if (lateSettled(prior, r.started_ms)) result = "undetermined";
        else {
          result = "failed";
          problems.push(`zugelassen, obwohl ${usedInput(prior)} + ${r.est_input_tokens} > ${t.max_input_tokens}`);
        }
      }
    }
    checks.push({ kind: "request", id: r.request_id, trial_id: r.trial_id, result, problems });
  }

  for (const x of rejections) {
    const problems = estimateProblems(x, byId, null);
    const n = (v: number | null) => v ?? Number.NaN;
    let consistent = true;
    switch (x.code) {
      case "input_limit":
        consistent = n(x.used_input_tokens) + n(x.est_input_tokens) > n(x.max_input_tokens);
        break;
      case "request_limit":
        consistent = n(x.used_requests) >= n(x.max_requests);
        break;
      case "output_limit":
        consistent = n(x.requested_output_tokens) <= 0 || n(x.used_output_tokens) + n(x.requested_output_tokens) > n(x.max_output_tokens);
        break;
    }
    if (!consistent) problems.push(`gespeicherte Werte begründen ${x.code} nicht`);
    let result: DecisionCheck["result"] = problems.length ? "failed" : "ok";
    if (x.code === "input_limit" && x.used_input_tokens !== null) {
      const prior = earlier(x.trial_id, x.rejected_ms, true);
      const recomputed = usedInput(prior);
      if (recomputed !== x.used_input_tokens) {
        if ((x.open_requests ?? 0) > 0 || lateSettled(prior, x.rejected_ms)) result = result === "failed" ? "failed" : "undetermined";
        else {
          result = "failed";
          problems.push(`verbrauchter Input ${x.used_input_tokens} ≠ Kostenbuch ${recomputed}`);
        }
      }
    }
    checks.push({ kind: "rejection", id: String(x.rejection_id), trial_id: x.trial_id, result, problems });
  }
  return checks;
}

export function buildEstimateComparison(requests: RequestRow[], rejections: RejectionRow[], trials: TrialInit[]): EstimateComparison {
  const checks = verifyDecisions(requests, rejections, trials);
  return {
    available: requests.some((r) => r.est_full !== null),
    models: compareModels(requests),
    rejections: rejections.filter((x) => x.code !== "experiment_halted").map(rejectionView),
    checks: {
      total: checks.length,
      ok: checks.filter((c) => c.result === "ok").length,
      failed: checks.filter((c) => c.result === "failed").length,
      undetermined: checks.filter((c) => c.result === "undetermined").length,
      failures: checks.filter((c) => c.result === "failed"),
      undetermined_items: checks.filter((c) => c.result === "undetermined"),
    },
  };
}

// ---------- Texte ----------

const tok = (v: number | null) => (v === null ? "unbekannt" : deNumber(v, 0));

const METHOD_LABEL = (gate: string | null, reason: string | null) =>
  gate === "incremental" ? (reason === "continuation" ? "inkrementell" : `voll (Rückfall: ${reason ?? "unbekannt"})`) : "voll";

/** Begründung eines Limitabbruchs für die Trialzeile (dauerhaft ab v0.1.3). null für Codes ohne Detail. */
export function limitStopDetail(x: RejectionRow): string | null {
  switch (x.code) {
    case "input_limit": {
      const open = (x.open_requests ?? 0) > 0 && x.used_input_tokens !== x.used_input_native ? `, mit Schätzung offener Requests ${tok(x.used_input_tokens)}` : "";
      return `nativ ${tok(x.used_input_native)} von ${tok(x.max_input_tokens)} Input verbraucht${open}, nächster Request geschätzt ${tok(x.est_input_tokens)}, Methode ${METHOD_LABEL(x.estimate_gate, x.estimate_reason)}`;
    }
    case "output_limit":
      return `Output ${tok(x.used_output_tokens)} von ${tok(x.max_output_tokens)} verbraucht oder reserviert, nächster Request verlangt ${tok(x.requested_output_tokens)}`;
    case "request_limit":
      return `${tok(x.used_requests)} von ${tok(x.max_requests)} Requests verbraucht`;
    default:
      return null;
  }
}

export const LIMIT_CODES = ["input_limit", "output_limit", "request_limit"] as const;

const REASON_LABELS: Record<EstimateReason, string> = {
  continuation: "Fortsetzung",
  first: "erster Request der Unterhaltung",
  prefix_mismatch: "Verlauf gekürzt oder geändert",
  no_assistant: "keine Antwort im Verlauf",
  fields_changed: "Tools/Format geändert",
  previous_unsettled: "vorheriger Request nicht abgerechnet",
};

const statCells = (s: RuleStats) => [String(s.settled), String(s.underestimated), tok(s.reserve_median === null ? null : Math.round(s.reserve_median)), tok(s.reserve_min), s.ratio_median === null ? "–" : deNumber(s.ratio_median, 2)];

/** Markdown-Abschnitt „Schätzvergleich“ (ohne Überschrift); Überschriftsebene setzt der Aufrufer. */
export function renderComparisonMarkdown(c: EstimateComparison, opts: { runLabel?: (trialId: string) => string } = {}): string[] {
  if (!c.available) return ["Kostenbuch vor v0.1.3: keine inkrementelle Schätzung protokolliert."];
  const out: string[] = [];
  out.push(
    "Volle Schätzung: Referenz × Faktor (+ Aufschlag) über den ganzen Request. Inkrementelle Schätzung: nativer Input + nativer Output des vorherigen Requests derselben Unterhaltung + ⌈Faktor × Referenz der neuen Nachrichten⌉ + Sicherheitszuschlag (ab v0.2.0: 256 Token), sonst Rückfall auf die volle. Reserve = Schätzung − nativ.",
    "",
    "| Rolle | Modell | Requests | Gate | inkrementell | Rückfälle (Grund: Anzahl) |",
    "|---|---|---:|---|---:|---|",
  );
  for (const m of c.models) {
    const reasons = FALLBACK_REASONS.filter((r) => m.fallback_reasons[r]).map((r) => `${REASON_LABELS[r]}: ${m.fallback_reasons[r]}`).join("; ") || "–";
    out.push(`| ${m.role} | ${m.model} | ${m.with_estimates} | ${m.gates.join(", ") || "–"} | ${m.method_counts.incremental} | ${reasons} |`);
  }
  out.push("", "| Rolle | Modell | Regel | abgerechnet | unterschätzt | Reserve Median | Reserve Minimum | Schätzung/nativ Median |", "|---|---|---|---:|---:|---:|---:|---:|");
  for (const m of c.models) {
    const rows: Array<[string, RuleStats]> = [["voll, alle", m.full], ["inkrementell, alle", m.incremental], ["voll, nur Fortsetzungen", m.full_on_continuations], ["inkrementell, nur Fortsetzungen", m.incremental_continuations]];
    for (const [label, s] of rows) out.push(`| ${m.role} | ${m.model} | ${label} | ${statCells(s).join(" | ")} |`);
  }
  const rej = c.rejections.filter((x) => x.code === "input_limit");
  out.push("");
  if (rej.length) {
    out.push("Abgelehnte Requests (Inputlimit) und die Entscheidung der jeweils anderen Regel an dieser Stelle:", "", "| Trial | Aufgabe | Stufe | Gate | voll | inkrementell | verbraucht (nativ) | Limit | andere Regel |", "|---|---|---|---|---:|---:|---:|---:|---|");
    for (const x of rej) {
      out.push(`| ${opts.runLabel ? opts.runLabel(x.trial_id) : x.trial_id} | ${x.task_id ?? "–"} | ${x.stage_id ?? "–"} | ${x.gate ?? "full"} | ${tok(x.est_full)} | ${tok(x.est_incremental)} | ${tok(x.used_input_tokens)} (${tok(x.used_input_native)}) | ${tok(x.max_input_tokens)} | ${x.other_rule ?? "–"} |`);
    }
  } else out.push("Keine Ablehnung wegen Inputlimit.");
  const k = c.checks;
  out.push("", `Nachrechnung der Limitentscheidungen: ${k.total} geprüft, ${k.ok} gleich, ${k.failed} abweichend, ${k.undetermined} nicht prüfbar (Vorgänger damals offen).`);
  for (const f of k.failures) out.push(`- Abweichung ${f.kind} ${f.id} (${f.trial_id}): ${f.problems.join("; ")}`);
  return out;
}
