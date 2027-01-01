import { z } from "zod";

/**
 * Preis einer konkreten Providerroute (Konzept 8.2). Die Einheit wird immer mitgespeichert,
 * damit ein Preis pro Token nie zusätzlich durch eine Million geteilt wird.
 */
export const RoutePrice = z.object({
  currency: z.literal("USD"),
  unit: z.enum(["per_million_tokens", "per_token"]),
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  // Optional: eigener Tarif für Cache-Lesen/-Schreiben; fehlt er, gilt der Inputpreis
  cache_read: z.number().nonnegative().optional(),
  cache_write: z.number().nonnegative().optional(),
  // Feste Gebühr je Request in USD (unabhängig von der Einheit oben)
  request_fee: z.number().nonnegative().default(0),
  source: z.string().min(1),
  retrieved_at: z.iso.datetime(),
});
export type RoutePrice = z.infer<typeof RoutePrice>;

/** Gespeicherter Wechselkurs für die EUR-Budgets (Konzept 7.3). */
export const FxRate = z.object({
  eur_per_usd: z.number().positive(),
  source: z.string().min(1),
  retrieved_at: z.iso.datetime(),
  // Tag, für den der Kurs gilt (v0.4.0, `--fx-date`); `retrieved_at` ist nur der Zeitpunkt der Eingabe.
  // Der Bericht nennt den Tag und warnt, wenn der Kurs beim Lauf älter als sieben Tage war.
  rate_date: z.iso.date().optional(),
});
export type FxRate = z.infer<typeof FxRate>;
