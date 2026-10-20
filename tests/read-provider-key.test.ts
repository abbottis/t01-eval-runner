// Einlesen des Providerschlüssels: genau ein Kandidat, Fehler ohne Inhalt. Nur erfundene Testwerte.
import { describe, expect, it } from "vitest";
import { extractProviderKey } from "../src/cli/read-provider-key.ts";

const FAKE = "sk-or-v1-testwert0000";

describe("extractProviderKey", () => {
  it.each([
    [`OPENROUTER_API_KEY=${FAKE}`],
    [`Service: OpenRouter API\nKey: ${FAKE}`],
    [`# Kommentar\n\n${FAKE}\n`],
    [`export OPENROUTER_API_KEY="${FAKE}"`],
  ])("liest genau einen Wert aus %j", (text) => {
    expect(extractProviderKey(text)).toBe(FAKE);
  });

  it.each([[""], ["Service: OpenRouter API"], [`${FAKE}\nKey: sk-or-v1-zweiter`]])("meldet nur „Format unklar“ bei %j", (text) => {
    expect(() => extractProviderKey(text)).toThrow(/^Format unklar$/);
  });

  it("nennt den Wert auch im Fehlerfall nicht", () => {
    try {
      extractProviderKey(`${FAKE}\n${FAKE}x`);
    } catch (e) {
      expect(String(e)).not.toContain("sk-or");
    }
  });
});
