/**
 * Geldbeträge werden intern als ganze Nano-USD (1e-9 USD) geführt, damit sich bei vielen
 * kleinen Buchungen kein Gleitkommafehler aufsummiert. 100 USD = 1e11 nano, weit unter 2^53.
 */
export const NANO_PER_USD = 1_000_000_000;

export function usdToNano(usd: number, mode: "round" | "ceil" = "round"): number {
  const v = usd * NANO_PER_USD;
  // Kleine Toleranz, damit 3.78 nicht durch Darstellungsfehler auf 3780000001 aufgerundet wird
  return mode === "ceil" ? Math.ceil(v - 1e-6) : Math.round(v);
}

export function nanoToUsd(nano: number): number {
  return nano / NANO_PER_USD;
}

export function eurLimitToNanoUsd(eur: number, eurPerUsd: number): number {
  // Budgetgrenze abrunden: lieber einen Request zu früh stoppen als zu spät
  return Math.floor((eur / eurPerUsd) * NANO_PER_USD);
}

export function nanoUsdToEur(nano: number, eurPerUsd: number): number {
  return (nano / NANO_PER_USD) * eurPerUsd;
}
