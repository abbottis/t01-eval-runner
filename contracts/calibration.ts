import { z } from "zod";
import { RelPath, TaskId } from "./common.ts";
import { CriterionId } from "./grade.ts";
import { ProviderConfig } from "./profile.ts";
import { FileRef } from "./suite-manifest.ts";

/**
 * Kalibrierung der Judges (Etappe C.3, Konzept 6.1, Abnahmetest 45).
 * Kalibrierset und Referenzurteile liegen in der Suite; die Kalibrier-Konfiguration beim Betreiber.
 */

/** Ein Kalibrierartefakt: ein Ordner wie der Endzustand eines Trials, dazu das menschliche Referenzurteil. */
export const CalibrationItem = z.object({
  item_id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "Kleinbuchstaben, Ziffern, Bindestrich"),
  task_id: TaskId,
  // good/faulty dienen der Anpassung von Ankern und Prompts; control ausdrücklich nicht (Konzept 6.1)
  kind: z.enum(["good", "faulty", "control"]),
  // Ordner relativ zur Suite; wird für jede Bewertung in den Laufordner kopiert
  artifacts: RelPath,
  // Pflicht für den Modus kalibrierung; die Vorprüfung kommt ohne Referenz aus
  reference: FileRef.optional(),
});

export const CalibrationSet = z
  .object({
    calibration_set_version: z.literal(1),
    items: z.array(CalibrationItem).min(1),
  })
  .superRefine((s, ctx) => {
    const seen = new Set<string>();
    for (const i of s.items) {
      if (seen.has(i.item_id)) ctx.addIssue({ code: "custom", message: `item_id doppelt: ${i.item_id}`, path: ["items"] });
      seen.add(i.item_id);
    }
  });

/** Menschliches Referenzurteil. `reviewed_by`/`reviewed_at` setzt nur die prüfende Person; ohne sie gilt es als Entwurf. */
export const CalibrationReference = z
  .object({
    calibration_reference_version: z.literal(1),
    item_id: z.string().min(1),
    task_id: TaskId,
    // Punkte je semantischem Kriterium der Aufgabe
    criteria: z.array(z.object({ id: CriterionId, points: z.union([z.literal(0), z.literal(1), z.literal(2)]) })),
    // Erwartete kritische Fehler, die ein Judge melden soll
    critical_flags: z.array(z.object({ id: z.string().min(1), triggered: z.boolean() })),
    expected_pass: z.boolean(),
    rationale: z.string().min(1),
    reviewed_by: z.string().min(1).optional(),
    reviewed_at: z.iso.datetime().optional(),
  })
  .refine((r) => (r.reviewed_by === undefined) === (r.reviewed_at === undefined), { message: "reviewed_by und reviewed_at nur gemeinsam", path: ["reviewed_by"] });

/** Kalibrier-Konfiguration des Betreibers (YAML). Eigenes Budget, nicht Teil eines Kandidatenprofils (Konzept 6.1). */
export const CalibrationConfig = z.object({
  calibration_config_version: z.literal(1),
  provider: ProviderConfig,
  // Gesamtrahmen der Kalibrierung in EUR; vor dem ersten Aufruf gegen den Worst Case geprüft
  budget_eur: z.number().positive(),
  // null = vorläufig 1,5 (wie Profil)
  tokenizer_factor: z.number().min(1.25).nullable(),
  // Bewertungen je Artefakt und Judge im Modus kalibrierung (Konzept 6.1: im Pilot dreimal)
  repeats: z.number().int().min(1).max(5),
  // Höchstdauer des ganzen Laufs
  max_minutes: z.number().positive(),
});

export type CalibrationItem = z.infer<typeof CalibrationItem>;
export type CalibrationSet = z.infer<typeof CalibrationSet>;
export type CalibrationReference = z.infer<typeof CalibrationReference>;
export type CalibrationConfig = z.infer<typeof CalibrationConfig>;
