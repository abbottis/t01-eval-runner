/**
 * Tokenizer-Faktoren der Judge-Modelle (Konzept 7.4 Punkt 2): f = max(1,25; größtes beobachtetes
 * Verhältnis nativ / Referenz × 1,1), ermittelt mit `npm run tokenizer-factors` aus echten Läufen.
 * Kandidaten tragen ihren Faktor im Profil (`model.tokenizer_factor`). Ein Judge ohne Eintrag
 * bekommt den Ausweichwert des Aufrufers (Screen: vorläufig 1,5; Kalibrierung: Konfiguration, sonst 1,5).
 * Jede Änderung der Tabelle erhöht `version`; der Lauf schreibt Version und verwendete Werte ins Manifest.
 */
export const JUDGE_TOKENIZER_FACTORS: { version: string; factors: Readonly<Record<string, number>> } = {
  // Version 1 (Tobias 2026-11-25): 16 Läufe (3 C.6-Screens, 13 Kalibrier-/Vorprüfungsläufe), je 685 Judge-Requests,
  // keine Unterschätzung. sol: max 0,959 → 1,25 (Untergrenze); flash: max 1,156 → 1,28.
  // Version 2 (Tobias 2026-11-29, Paar t01-judges-3): qwen4-max als Judge, 147 Requests, Median 0,995, max 1,128 → 1,25;
  // sol bestätigt (max 0,959). hydrogen 1,26 nur zur Dokumentation (kein Judge des aktuellen Paars).
  version: "2",
  factors: {
    "openai/gpt-6.1-sol": 1.25,
    "google/gemini-3.8-flash": 1.28,
    "qwen/qwen4-max": 1.25,
    "google/gemini-4-hydrogen": 1.26,
  },
};

export const MIN_TOKENIZER_FACTOR = 1.25;
export const TOKENIZER_FACTOR_MARGIN = 1.1;

export interface JudgeFactor {
  model: string;
  factor: number;
  source: "table" | "fallback";
}

export function judgeTokenizerFactor(
  model: string,
  fallback: number,
  table: Readonly<Record<string, number>> = JUDGE_TOKENIZER_FACTORS.factors,
): JudgeFactor {
  const f = table[model];
  return f === undefined ? { model, factor: fallback, source: "fallback" } : { model, factor: f, source: "table" };
}

/** Empfehlung nach Konzept 7.4, auf zwei Nachkommastellen aufgerundet. */
export function recommendTokenizerFactor(maxRatio: number): number {
  return Math.max(MIN_TOKENIZER_FACTOR, Math.ceil(maxRatio * TOKENIZER_FACTOR_MARGIN * 100 - 1e-9) / 100);
}
