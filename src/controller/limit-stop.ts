/**
 * Welche Abbrüche „Aufgabenlimit erreicht“ sind und deshalb bewertet werden (v0.4.0; Konzept 6.3 und 9, Abnahmetest 47).
 *
 * Ein Versuch, der an Request-, Input-, Output- oder Zeitlimit der Aufgabe endet, wird wie ein regulär beendeter
 * Versuch bewertet (deterministische Prüfer und Judges). Er bleibt nicht bestanden; Punkte und kritische Fehler des
 * Arbeitsstands stehen mit dem Vermerk „Limit erreicht“ daneben.
 *
 * Ohne Bewertung bleiben: abgerechneter Output über dem Outputrahmen (7.4 Punkt 3), Budgetstopp, Experimentstopp,
 * ein Ende an der Frist des Experiments statt der Aufgabe und Infrastrukturfehler.
 */

/** Ablehnungscodes des Proxys an einer Grenze des Versuchs (Kostenbuch `reserve`). */
export const TASK_LIMIT_CODES = ["request_limit", "input_limit", "output_limit", "deadline"] as const;

/** Grund, wenn die Frist des Versuchs abläuft, ohne dass der Proxy einen Request abgelehnt hat. */
export const TIME_LIMIT_REASON = "Bearbeitungszeit abgelaufen";

/** A7: Anfang des Grunds, wenn die Bauzeit abläuft (Konzept 4.1 A7 „Abgelaufene Bauzeit“). */
export const BUILD_TIME_REASON = "Bauzeit abgelaufen";

/** A1: Anfang des Grunds, wenn eine Stufe am Höchstwert je Antwort endet (Konzept 4.1 A1 „Stufe ohne Inhalt“). */
export const EMPTY_STAGE_REASON = "Stufe ohne Inhalt";

/** Grund ist ein Zeitlimit; bewertet wird nur, wenn die Frist die der Aufgabe war und nicht die des Experiments. */
export function isTimeLimit(reason: string): boolean {
  return reason === "deadline" || reason === TIME_LIMIT_REASON;
}

/**
 * Grund ist ein Aufgabenlimit. Verglichen wird der ganze Code: Der Grund für einen überschrittenen Outputrahmen
 * beginnt ebenfalls mit `output_limit`, ist aber kein Aufgabenlimit.
 */
export function isTaskLimit(reason: string): boolean {
  return (
    (TASK_LIMIT_CODES as readonly string[]).includes(reason) ||
    reason === TIME_LIMIT_REASON ||
    reason.startsWith(BUILD_TIME_REASON) ||
    reason.startsWith(EMPTY_STAGE_REASON)
  );
}

/**
 * Gültig ausgeführt und bewertet (Konzept 9, 10.1): bestanden, nicht bestanden, Urteil offen oder ab v0.4.0 ein
 * bewerteter Versuch am Aufgabenlimit („regulärer Fehlschlag“). Maß für die Abdeckung, nicht für den Erfolg.
 */
export function isEvaluated(r: { status: string; grade: unknown; diagnostics?: { limit_reached?: true } | undefined }): boolean {
  return ["passed", "failed", "pending_review"].includes(r.status) || (r.status === "limit_stopped" && r.diagnostics?.limit_reached === true && r.grade !== null);
}
