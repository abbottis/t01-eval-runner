import { z } from "zod";

/**
 * Abschlussstatus eines Trials. Abbruch, Fehlschlag und Infrastrukturfehler bleiben
 * unterscheidbar (Konzept 9, Abnahmetest 13).
 */
export const TrialStatus = z.enum([
  "passed", //          bestanden
  "failed", //          ausgeführt, fachlich nicht bestanden
  "limit_stopped", //   kontrolliert gestoppt: Request-, Token-, Zeit- oder Budgetgrenze
  "infra_error", //     Fehler der Umgebung, kein Modellversagen
  "not_run", //         nie gestartet, z. B. nach Deadline oder Budgetstopp
  "pending_review", //  ausgeführt, Bestehensentscheidung offen (Grader fehlt oder Urteil prüfbedürftig, Konzept 9)
]);
export type TrialStatus = z.infer<typeof TrialStatus>;
