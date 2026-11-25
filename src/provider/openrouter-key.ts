/**
 * Startprüfung des Providerschlüssels über GET /key (OpenRouter). Ein abgelaufener oder gesperrter Schlüssel
 * soll den Lauf vor dem ersten Kandidaten- oder Judge-Request verhindern, statt jeden Request mit 401 enden zu
 * lassen (Befund qwen-Screen 2026-11-25). Zahlen aus der Antwort erscheinen nicht in der Meldung.
 */
export async function keyBlocker(
  baseUrl: string,
  apiKey: string,
  budgetUsd: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  let r: Response;
  try {
    r = await fetchImpl(`${baseUrl}/key`, { headers: { authorization: `Bearer ${apiKey}` } });
  } catch (e) {
    return `Schlüsselprüfung über ${baseUrl}/key nicht erreichbar (${(e as Error).message})`;
  }
  if (r.status === 401 || r.status === 403) return `Provider lehnt den Schlüssel ab (HTTP ${r.status}): Schlüssel abgelaufen oder ungültig`;
  if (!r.ok) return `Schlüsselprüfung über ${baseUrl}/key antwortete HTTP ${r.status}`;
  let body: any;
  try {
    body = await r.json();
  } catch {
    return `Schlüsselprüfung über ${baseUrl}/key lieferte kein JSON`;
  }
  const remaining = body?.data?.limit_remaining;
  // null oder fehlend: Schlüssel ohne eigenes Limit
  if (typeof remaining === "number" && remaining < budgetUsd) return "Restlimit des Schlüssels liegt unter dem Experimentbudget";
  return null;
}
