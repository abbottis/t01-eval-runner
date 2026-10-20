import { readFile } from "node:fs/promises";

/**
 * Liest genau einen Providerschlüssel aus einer lokalen Datei außerhalb des Repos.
 * Akzeptiert je Zeile `OPENROUTER_API_KEY=<wert>`, `Key: <wert>` oder den nackten Wert;
 * Leer-, Kommentar- und Beschriftungszeilen ohne Schlüssel (z. B. `Service: …`) werden übergangen.
 * Weiter nur bei genau einem Kandidaten. Fehlermeldungen enthalten nie Inhalt, Teile oder Länge.
 * Der Wert gehört ausschließlich in die Konfiguration des Proxys (upstream.apiKey).
 */
export function extractProviderKey(text: string): string {
  const candidates: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const value = line
      .replace(/^export\s+/, "")
      .replace(/^OPENROUTER_API_KEY\s*=\s*/, "")
      .replace(/^Key\s*:\s*/i, "")
      .replace(/^["']|["']$/g, "");
    if (/^sk-or-[A-Za-z0-9_-]+$/.test(value)) candidates.push(value);
  }
  if (candidates.length !== 1) throw new Error("Format unklar");
  return candidates[0]!;
}

export async function readProviderKey(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error("Schlüsseldatei nicht lesbar");
  }
  return extractProviderKey(text);
}
