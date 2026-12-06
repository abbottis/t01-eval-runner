import type { RequestRow, Role } from "./ledger.ts";
import { estimateFromReference } from "./tokenizer.ts";
import { MIN_TOKENIZER_FACTOR, recommendTokenizerFactor, TOKENIZER_FACTOR_MARGIN } from "./tokenizer-factors.ts";

/**
 * Auswertung des Tokenizer-Faktors je Modell aus abgerechneten Requests (Konzept 7.4 Punkt 2).
 * Rein offline: liest nur Kostenbuchzeilen, kein Modell- oder Netzaufruf.
 */

export interface RunSource {
  /** Anzeigename, z. B. Laufordner */
  label: string;
  rows: RequestRow[];
  /** Für Kostenbücher ohne Spalte ref_input_tokens: im Lauf verwendeter Faktor; Referenz = est_input_tokens / Faktor. */
  factorUsed?: number;
}

export interface Observation {
  run: string;
  request_id: string;
  role: Role;
  model: string;
  reference: number;
  native: number;
  /** (nativ − angesetzter Aufschlag) / Referenz; ohne `--offset` gleich nativ / Referenz */
  ratio: number;
  factor_used: number;
  /** Im Lauf verwendeter Aufschlag je Request (0 in Kostenbüchern bis v0.1.1) */
  offset_used: number;
  /** ledger: Referenz gespeichert; derived: aus Schätzung und angegebenem Faktor zurückgerechnet */
  reference_source: "ledger" | "derived";
}

export interface ModelFactor {
  model: string;
  roles: Role[];
  runs: string[];
  requests: number;
  max_ratio: number;
  median_ratio: number;
  max_request: { run: string; request_id: string; reference: number; native: number };
  /** Kleinster und größter im Lauf verwendeter Faktor */
  factor_used: { min: number; max: number };
  /** Requests, bei denen nativ > Schätzung (Stopp im Lauf) */
  underestimated: number;
  /** Für die Empfehlung angesetzter Aufschlag je Request (nur Kandidaten, `--offset`); 0 = reiner Faktor */
  offset: number;
  recommended: number;
  derived_only: boolean;
}

export interface Skipped {
  run: string;
  reason: string;
  requests: number;
}

export interface FactorAnalysis {
  formula: string;
  models: ModelFactor[];
  skipped: Skipped[];
}

/**
 * `candidateOffset`: angesetzter Aufschlag je Kandidatenrequest für die Empfehlung (v0.1.2). Das Verhältnis wird dann
 * als (nativ − Aufschlag) / Referenz gerechnet; Judges bleiben ohne Aufschlag.
 */
export function collectObservations(src: RunSource, candidateOffset = 0): { observations: Observation[]; skipped: Skipped[] } {
  const observations: Observation[] = [];
  const skip = new Map<string, number>();
  const bump = (reason: string) => skip.set(reason, (skip.get(reason) ?? 0) + 1);
  for (const r of src.rows) {
    if (r.status !== "settled" || r.cost_source === "rejected") {
      bump("nicht abgerechnet oder abgelehnt");
      continue;
    }
    if (r.input_tokens === null || r.input_tokens <= 0) {
      bump("ohne native Inputtokens");
      continue;
    }
    let reference: number;
    let factor: number;
    let source: Observation["reference_source"];
    if (r.ref_input_tokens !== null && r.ref_input_tokens > 0) {
      reference = r.ref_input_tokens;
      factor = r.tokenizer_factor ?? r.est_input_tokens / r.ref_input_tokens;
      source = "ledger";
    } else if (src.factorUsed !== undefined) {
      // est = ceil(ref × f): Rückrechnung weicht um weniger als 1/f Token ab
      reference = r.est_input_tokens / src.factorUsed;
      factor = src.factorUsed;
      source = "derived";
    } else {
      bump("ohne Referenzwert (Kostenbuch vor dieser Spalte; Faktor mit @<faktor> angeben)");
      continue;
    }
    const applied = r.role === "candidate" ? candidateOffset : 0;
    observations.push({
      run: src.label,
      request_id: r.request_id,
      role: r.role,
      model: r.model,
      reference,
      native: r.input_tokens,
      ratio: (r.input_tokens - applied) / reference,
      factor_used: factor,
      offset_used: r.tokenizer_offset ?? 0,
      reference_source: source,
    });
  }
  return { observations, skipped: [...skip].map(([reason, requests]) => ({ run: src.label, reason, requests })) };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function analyzeFactors(sources: RunSource[], candidateOffset = 0): FactorAnalysis {
  const all: Observation[] = [];
  const skipped: Skipped[] = [];
  for (const src of sources) {
    const c = collectObservations(src, candidateOffset);
    all.push(...c.observations);
    skipped.push(...c.skipped);
  }
  const byModel = new Map<string, Observation[]>();
  for (const o of all) byModel.set(o.model, [...(byModel.get(o.model) ?? []), o]);
  const models: ModelFactor[] = [...byModel].map(([model, obs]) => {
    const top = obs.reduce((a, b) => (b.ratio > a.ratio ? b : a));
    const used = obs.map((o) => o.factor_used);
    return {
      model,
      roles: [...new Set(obs.map((o) => o.role))].sort(),
      runs: [...new Set(obs.map((o) => o.run))],
      requests: obs.length,
      max_ratio: top.ratio,
      median_ratio: median(obs.map((o) => o.ratio)),
      max_request: { run: top.run, request_id: top.request_id, reference: Math.round(top.reference), native: top.native },
      factor_used: { min: Math.min(...used), max: Math.max(...used) },
      underestimated: obs.filter((o) => o.native > estimateFromReference(o.reference, o.factor_used, o.offset_used)).length,
      offset: obs.some((o) => o.role === "candidate") ? candidateOffset : 0,
      recommended: recommendTokenizerFactor(top.ratio),
      derived_only: obs.every((o) => o.reference_source === "derived"),
    };
  });
  models.sort((a, b) => a.model.localeCompare(b.model));
  const ratio = candidateOffset > 0 ? `(nativ − ${candidateOffset}) / Referenz bei Kandidaten, sonst nativ / Referenz` : "nativ / Referenz";
  return { formula: `f = max(${MIN_TOKENIZER_FACTOR}; größtes Verhältnis ${ratio} × ${TOKENIZER_FACTOR_MARGIN}), aufgerundet auf 0,01`, models, skipped };
}

const de = (n: number, digits = 2) => n.toFixed(digits).replace(".", ",");

export function renderFactorsMarkdown(a: FactorAnalysis, runs: string[]): string {
  const out: string[] = [];
  out.push("# Tokenizer-Faktor je Modell", "");
  out.push(`Formel (Konzept 7.4): ${a.formula.replace(/(\d)\.(\d)/g, "$1,$2")}.`);
  out.push("Referenz: o200k_base über Nachrichten und Tools plus Aufschlag je Nachricht und Tool, vor dem Faktor.", "");
  out.push("Läufe:", ...runs.map((r) => `- ${r}`), "");
  const withOffset = a.models.some((m) => m.offset > 0);
  out.push(`| Modell | Rolle | Requests | Median nativ/Ref. | Max nativ/Ref. | Faktor im Lauf | Unterschätzt | Empfehlung |${withOffset ? " Aufschlag |" : ""}`);
  out.push(`|---|---|---:|---:|---:|---:|---:|---:|${withOffset ? "---:|" : ""}`);
  for (const m of a.models) {
    const used = m.factor_used.min === m.factor_used.max ? de(m.factor_used.min) : `${de(m.factor_used.min)}–${de(m.factor_used.max)}`;
    out.push(`| ${m.model} | ${m.roles.join(", ")} | ${m.requests} | ${de(m.median_ratio, 3)} | ${de(m.max_ratio, 3)} | ${used} | ${m.underestimated} | **${de(m.recommended)}** |${withOffset ? ` ${m.offset} |` : ""}`);
  }
  if (withOffset) out.push("", "Verhältnisse und Empfehlung mit Aufschlag: (nativ − Aufschlag) / Referenz; im Profil `tokenizer_factor` = Empfehlung und `tokenizer_offset` = Aufschlag setzen.");
  out.push("");
  if (a.models.some((m) => m.derived_only)) out.push("Referenz bei Modellen aus älteren Kostenbüchern aus Schätzung und angegebenem Faktor zurückgerechnet (Abweichung unter 1 Token je Request).", "");
  if (a.skipped.length) {
    out.push("Nicht berücksichtigt:", ...a.skipped.map((s) => `- ${s.run}: ${s.requests} Requests ${s.reason}`), "");
  }
  return `${out.join("\n")}\n`;
}
