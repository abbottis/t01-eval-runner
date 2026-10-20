import type { z } from "zod";

/** Zod-Fehler als lesbare Zeilen mit Pfadangabe. */
export function formatIssues(label: string, error: z.ZodError): string[] {
  return error.issues.map((i) => `${label}${i.path.length ? ` [${i.path.join(".")}]` : ""}: ${i.message}`);
}
