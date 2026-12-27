import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Nachweisdateien der Schlussabrechnung über den Key-Verbrauch (Konzept 1.6, 7.4 Punkt 6) im Ordner des Kostenbuchs:
 * `settlement.json` (v0.3.0), Folgeabrechnungen `settlement-2.json`, `settlement-3.json` … (v0.3.1).
 * Frühere Nachweise werden nie geändert.
 */

export const SETTLEMENT_FILE = "settlement.json";

/** Nachweisdatei der n-ten Abrechnung (n ab 1) */
export function settlementFile(index: number): string {
  return index === 1 ? SETTLEMENT_FILE : `settlement-${index}.json`;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Vorhandene Abrechnungen in Reihenfolge, lückenlos ab 1 */
export async function existingSettlements(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (let i = 1; await exists(join(dir, settlementFile(i))); i++) out.push(settlementFile(i));
  return out;
}

export interface SettlementSummary {
  file: string;
  created_at: string;
  residual_usd: number;
  open_requests: number;
  /** Requests, auf die gebucht wurde; fehlt nur in Nachweisen ohne `allocations` */
  request_ids?: string[];
}

/** Kurzfassung aller gebuchten Abrechnungen für den Bericht; unlesbare Dateien sind ein Fehler, kein stilles Weglassen */
export async function loadSettlements(dir: string): Promise<SettlementSummary[]> {
  const out: SettlementSummary[] = [];
  for (const file of await existingSettlements(dir)) {
    const s = JSON.parse(await readFile(join(dir, file), "utf8")) as Partial<SettlementSummary> & { booked?: boolean; allocations?: Array<{ request_id: string }> };
    if (s.booked !== true || typeof s.created_at !== "string" || typeof s.residual_usd !== "number" || typeof s.open_requests !== "number") {
      throw new Error(`${file}: unvollständiger Nachweis der Schlussabrechnung`);
    }
    out.push({ file, created_at: s.created_at, residual_usd: s.residual_usd, open_requests: s.open_requests, ...(s.allocations ? { request_ids: s.allocations.map((a) => a.request_id) } : {}) });
  }
  return out;
}
