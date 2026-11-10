import type { CalibrationReport } from "./run.ts";

/** Bericht `calibration.md`: Befunde, keine Freigabe. Offline aus calibration.json erzeugt. */

const n = (v: number | null, d = 2) => (v === null ? "-" : v.toFixed(d));
const pct = (v: number | null) => (v === null ? "-" : `${Math.round(v * 100)} %`);
const int = (v: number | null) => (v === null ? "-" : String(v));

export function renderCalibrationMarkdown(r: CalibrationReport): string {
  const L: string[] = [];
  L.push(`# ${r.mode === "vorpruefung" ? "Vorprüfung" : "Kalibrierung"} der Judges`, "");
  L.push(`Lauf ${r.run_id}, erstellt ${r.created_at}. Runner ${r.runner.version} (${r.runner.commit}), Suite ${r.suite.suite_id} ${r.suite.suite_version} (${r.suite.commit ?? "Commit unbekannt"}).`);
  if (r.pair) L.push(`Paar ${r.pair.pair_id} ${r.pair.pair_version}: ${r.pair.judges.map((j) => `${j.judge_id} = ${j.model}${j.provider_order ? ` über ${j.provider_order.join(", ")}` : ""}`).join("; ")}.`);
  L.push(`Kurs ${r.fx.eur_per_usd} EUR/USD (${r.fx.source}). Budget ${r.budget_eur.toFixed(2)} EUR, Worst Case ${n(r.worst_case_eur)} EUR, Wiederholungen ${r.repeats}.`, "");
  L.push("Dieser Bericht ist keine Freigabe. Ob Paar, Prompts oder Anker überarbeitet werden, entscheidet die prüfende Person.", "");
  if (!r.started || r.stop_reason) L.push(`**${r.started ? "Abgebrochen" : "Nicht gestartet"}:** ${r.stop_reason}`, "");
  for (const note of r.notes) L.push(`- ${note}`);
  if (r.notes.length) L.push("");

  L.push("## Artefakte", "", "| Artefakt | Aufgabe | Art | Referenz | Fehler |", "|---|---|---|---|---|");
  for (const i of r.items) L.push(`| ${i.item_id} | ${i.task_id} | ${i.kind} | ${i.reference} | ${i.error ?? ""} |`);
  L.push("");

  L.push("## Antworten und Belege", "");
  const byJudge = new Map<string, typeof r.vote_checks>();
  for (const v of r.vote_checks) byJudge.set(v.judge_id, [...(byJudge.get(v.judge_id) ?? []), v]);
  L.push("| Judge | Urteile | gültig | nach Wiederholung gültig | ungültig | fehlend | Belege wörtlich im Material |", "|---|---:|---:|---:|---:|---:|---:|");
  for (const [judge, vs] of byJudge) {
    const c = (k: string) => vs.filter((v) => v.validity === k).length;
    const found = vs.reduce((s, v) => s + v.evidence_found, 0);
    const total = vs.reduce((s, v) => s + v.evidence_total, 0);
    L.push(`| ${judge} | ${vs.length} | ${c("valid")} | ${c("valid_after_retry")} | ${c("invalid")} | ${c("missing")} | ${total ? `${found}/${total}` : "-"} |`);
  }
  const errs = r.vote_checks.filter((v) => v.error);
  if (errs.length) {
    L.push("", "Fehlermeldungen:");
    for (const v of errs) L.push(`- ${v.item_id} r${v.repeat} ${v.judge_id}: ${v.error}`);
  }
  L.push("");

  L.push("## Aufrufe", "", "| Artefakt | Wdh. | Judge | Versuch | Status | Input | Output | Reasoning | Anteil | Deckel eingehalten | erschöpft | Kosten USD |", "|---|---:|---|---:|---|---:|---:|---:|---:|---|---|---:|");
  for (const c of r.calls) {
    L.push(`| ${c.item_id} | ${c.repeat} | ${c.judge_id} | ${c.attempt} | ${c.status} | ${int(c.input_tokens)} | ${int(c.output_tokens)} | ${int(c.reasoning_tokens)} | ${pct(c.reasoning_share)} | ${c.reasoning_within_cap === null ? "-" : c.reasoning_within_cap ? "ja" : "nein"} | ${c.reasoning_exhausted ? "ja" : "nein"} | ${n(c.cost_usd, 6)} |`);
  }
  L.push("", `Summe: ${r.totals.calls} Aufrufe, ${n(r.totals.cost_usd, 4)} USD, ${n(r.totals.cost_eur, 4)} EUR; offen ${r.totals.open_requests}.`, "");
  const maxIn = Math.max(0, ...r.calls.map((c) => c.input_tokens ?? 0));
  const maxOut = Math.max(0, ...r.calls.map((c) => c.output_tokens ?? 0));
  if (r.calls.length) L.push(`Höchstwerte je Aufruf: Input ${maxIn}, Output ${maxOut} Tokens. Grundlage, um die Judge-Limits zu bestätigen oder anzupassen.`, "");

  L.push("## Vergleich mit den Referenzurteilen", "");
  if (!r.groups.length) L.push("Keine Urteile.", "");
  for (const g of r.groups) {
    L.push(`### ${g.task_id}, ${g.subset === "control" ? "Kontrollartefakte" : "Anpassungsartefakte"} (${g.items} Artefakte, ${g.judgments} Urteile)`, "");
    L.push("| Prüfer | n | falsch bestanden | falsch durchgefallen | krit. übersehen | krit. zusätzlich | MAE Kriterium | MAE Aufgabe | Streuung je Kriterium | Wechsel Bestehen |", "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const m of g.raters) {
      L.push(`| ${m.rater} | ${m.n} | ${m.false_pass} | ${m.false_fail} | ${m.missed_critical} | ${m.extra_critical} | ${n(m.mae_criterion)} | ${n(m.mae_total)} | ${n(m.repeat_spread)} | ${m.pass_flips} |`);
    }
    L.push("", `Konflikte 0/2: ${pct(g.conflict_rate)}; needs_review: ${pct(g.needs_review_rate)}; gemeinsame Abweichungen beider Judges in dieselbe Richtung: ${g.shared_errors} (keine Bestätigung); ungültig/fehlend: ${Object.entries(g.invalid_votes).map(([k, v]) => `${k} ${v}`).join(", ")}.`, "");
  }
  L.push("Die Stichprobe ist klein. Übereinstimmung zweier Judges ist kein Zuverlässigkeitsbeweis.", "");
  return `${L.join("\n")}\n`;
}
