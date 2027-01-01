import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { TaskEntry } from "../../contracts/index.ts";

/**
 * Limithinweise für Kandidaten (v0.4.0; Konzept 7.2 „Limits sind den Kandidaten bekannt“, Abnahmetest 46).
 *
 * 1. Der Rahmenprompt nennt die Limits des Versuchs aus dem Manifest (`limitPromptLines`).
 * 2. Jedes Werkzeugergebnis endet mit dem laufenden Stand aus dem Kostenbuch (`installToolResultNotes`),
 *    denn den verbrauchten Input kann ein Modell nicht selbst zählen.
 *
 * Beides hängt nur von Manifest und Kostenbuch ab, nicht vom Profil: Die Hinweise sind für alle Kandidaten
 * wortgleich. Sie zählen zum Input des Versuchs.
 */

/** Anfang der Standzeile; der Rahmenprompt nennt ihn, Tests und Auswertung erkennen die Zeile daran. */
export const LIMIT_STATUS_PREFIX = "Rahmen:";

/** Verbrauch gegen die Grenzen eines Versuchs; die Token- und Requestwerte stammen aus dem Kostenbuch. */
export interface TrialLimitStatus {
  requests: { used: number; max: number };
  input_tokens: { used: number; max: number };
  output_tokens: { used: number; max: number };
  /** Verstrichene und verfügbare Zeit; `label` weicht bei A7 ab (Bauzeit) */
  time: { elapsed_ms: number; total_ms: number; label?: string };
  /** Weitere Zähler des Ausführungswegs, z. B. „Validierung 2 von 5“ (A7) */
  extra?: string[];
}

const minutesText = (m: number) => String(m).replace(".", ",");

/**
 * Limits des Versuchs für den Rahmenprompt. `maxOutputPerRequest` ist der Höchstwert je Antwort, den der Runner
 * tatsächlich sendet (Manifestwert oder ein Viertel des Outputrahmens).
 */
export function limitPromptLines(task: Pick<TaskEntry, "limits" | "n8n_build">, maxOutputPerRequest: number): string[] {
  const l = task.limits;
  const b = task.n8n_build;
  return [
    "Für diesen Versuch gilt ein fester Rahmen:",
    `- Modellaufrufe: höchstens ${l.max_requests}. Jede deiner Antworten ist ein Aufruf, auch wenn sie nur ein Werkzeug aufruft.`,
    `- Inputtokens: höchstens ${l.max_input_tokens}, summiert über alle Aufrufe. Jeder Aufruf überträgt den gesamten bisherigen Verlauf erneut.`,
    `- Outputtokens: höchstens ${l.max_output_tokens}, summiert über alle Aufrufe und einschließlich Denkanteil; je Antwort höchstens ${maxOutputPerRequest}.`,
    b
      ? `- Bearbeitungszeit: höchstens ${minutesText(l.max_minutes)} Minuten, davon höchstens ${minutesText(b.build_minutes)} Minuten Bauzeit für dich; in der übrigen Zeit führt die Testumgebung den Workflow aus.`
      : `- Bearbeitungszeit: höchstens ${minutesText(l.max_minutes)} Minuten.`,
    ...(b ? [`- Validierungen: höchstens ${b.validator_max_calls} Aufrufe des Validierungswerkzeugs.`] : []),
    `Ist eine Grenze erreicht, endet die Bearbeitung sofort. Bewertet wird dann der Stand im Arbeitsverzeichnis; der Versuch gilt als nicht bestanden. Am Ende jedes Werkzeugergebnisses steht der aktuelle Stand in einer Zeile, die mit „${LIMIT_STATUS_PREFIX}“ beginnt.`,
  ];
}

/** Anteil in ganzen Prozent, kaufmännisch gerundet; nie negativ. */
function percent(used: number, max: number): number {
  return max > 0 ? Math.max(0, Math.round((100 * used) / max)) : 0;
}

/** m:ss, abgerundet auf ganze Sekunden; nie negativ. */
function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Standzeile, z. B. „Rahmen: Request 5 von 15, Input 61 %, Output 40 %, Zeit 3:10 von 7:00“. */
export function formatLimitStatus(s: TrialLimitStatus): string {
  return [
    `${LIMIT_STATUS_PREFIX} Request ${s.requests.used} von ${s.requests.max}`,
    `Input ${percent(s.input_tokens.used, s.input_tokens.max)} %`,
    `Output ${percent(s.output_tokens.used, s.output_tokens.max)} %`,
    `${s.time.label ?? "Zeit"} ${clock(s.time.elapsed_ms)} von ${clock(s.time.total_ms)}`,
    ...(s.extra ?? []),
  ].join(", ");
}

/** Protokoll einer angehängten Standzeile (für `pi/run.json`): welches Werkzeugergebnis welchen Stand bekam. */
export interface ToolResultNote {
  tool_call_id: string;
  tool: string;
  note: string | null;
}

/**
 * Hängt an jedes Werkzeugergebnis, das an das Modell geht, eine Textzeile an. Der Eingriff sitzt in
 * `agent.transformContext`, also unmittelbar vor dem Senden, und erfasst damit auch Ergebnisse, die Pi ohne
 * Werkzeuglauf erzeugt (abgeschnittener Werkzeugaufruf, unbekanntes Werkzeug, Abbruch).
 *
 * Die Zeile wird je Werkzeugaufruf genau einmal gebildet, beim ersten Senden, und danach unverändert wiederholt.
 * So bleibt der bereits gesendete Verlauf bei jedem Folgerequest und bei Pi-Retries bytegleich; darauf stützt sich
 * die inkrementelle Inputschätzung des Proxys (Konzept 7.4 Punkt 2). Die gespeicherten Session-Nachrichten bleiben
 * unverändert; was angehängt wurde, steht in `notes`.
 */
export function installToolResultNotes(session: AgentSession, note: () => string | null): { notes: ToolResultNote[] } {
  const byCall = new Map<string, string | null>();
  const notes: ToolResultNote[] = [];
  const previous = session.agent.transformContext;
  session.agent.transformContext = async (messages, signal) => {
    const base = previous ? await previous(messages, signal) : messages;
    return base.map((m) => {
      if (m.role !== "toolResult") return m;
      if (!byCall.has(m.toolCallId)) {
        const text = note();
        byCall.set(m.toolCallId, text);
        notes.push({ tool_call_id: m.toolCallId, tool: m.toolName, note: text });
      }
      const text = byCall.get(m.toolCallId);
      return text ? { ...m, content: [...m.content, { type: "text" as const, text }] } : m;
    });
  };
  return { notes };
}
