# Entwicklung

## Voraussetzungen

- Node 22 LTS (`.nvmrc`, mindestens 22.13 wegen `node:sqlite`)
- `npm ci`

## Befehle

| Befehl | Zweck |
|---|---|
| `npm run check` | Typprüfung und alle Tests |
| `npm test` | nur Tests (Vitest) |
| `npm run contracts:export` | JSON-Schemata in `contracts/json/` neu erzeugen; danach committen |

## Regeln

- **Keine echten API-Kosten in Tests oder CI.** Alle Providerantworten in `tests/` sind simuliert. Ein realer Modellaufruf ist ein bewusst ausgelöstes Experiment mit eigenem Kostenbuch, nie Teil eines Softwaretests (Konzept 12.5, Abnahmetest 43).
- **Keine Suiteinhalte im Runner.** Aufgaben, Prompts, Rubriken und Referenzen liegen nur in `t01-praxis-eval`. `tests/fixtures/` enthält ausschließlich Platzhalter für Softwaretests.
- **Keine Schlüssel im Repo.** Profile nennen nur den Namen der Umgebungsvariable.
- **Abnahmetests benennen.** Tests, die einen Abnahmetest aus Konzept 14.2 nachweisen, heißen `tests/acc-<nr>-….test.ts`, und `SPEC.md` verweist darauf. Ein Abnahmetest gilt erst mit grünem Test als erfüllt.
- **Versionen exakt pinnen.** Abhängigkeiten ohne `^` oder `~`.
- **Configs selbstdokumentierend.** YAML-Beispiele erklären jedes Feld per Inline-Kommentar.
- Arbeit auf Branches, Änderungen per Pull Request.
