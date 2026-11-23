# Entwicklung

## Voraussetzungen

- Node 22 LTS (`.nvmrc`, mindestens 22.13 wegen `node:sqlite`)
- `npm ci`
- Für `npm run test:mac` zusätzlich eine Container-Laufzeit (Docker Desktop, OrbStack oder Colima). `scripts/check-mac.sh` prüft die Voraussetzungen und installiert nichts.

## Befehle

| Befehl | Zweck |
|---|---|
| `npm run check` | Typprüfung und alle Tests |
| `npm test` | nur Tests (Vitest), ohne Container; so läuft auch die CI |
| `npm run test:mac` | Integrationstests mit Containern (`tests/*.mac.test.ts`), z. B. Netz- und Dateisystem-Isolation; nicht in der CI |
| `npm run contracts:export` | JSON-Schemata in `contracts/json/` neu erzeugen; danach committen |
| `npm run report -- --run runs/<lauf> [--suite <pfad>]` | Berichtsdateien eines vorhandenen Laufs aus Rohdaten neu erzeugen, ohne Modell- und Netzaufruf; `--suite` nur für Läufe vor C.5 (Bereich und Titel) |

## Regeln

- **Keine echten API-Kosten in Tests oder CI.** Alle Providerantworten in `tests/` sind simuliert. Ein realer Modellaufruf ist ein bewusst ausgelöstes Experiment mit eigenem Kostenbuch, nie Teil eines Softwaretests (Konzept 12.5, Abnahmetest 43).
- **Keine Suiteinhalte im Runner.** Aufgaben, Prompts, Rubriken und Referenzen liegen nur in `t01-praxis-eval`. `tests/fixtures/` enthält ausschließlich Platzhalter für Softwaretests.
- **Keine Schlüssel im Repo.** Profile nennen nur den Namen der Umgebungsvariable.
- **Abnahmetests benennen.** Tests, die einen Abnahmetest aus Konzept 14.2 nachweisen, heißen `tests/acc-<nr>-….test.ts`, und `SPEC.md` verweist darauf. Ein Abnahmetest gilt erst mit grünem Test als erfüllt. Tests, die eine Container-Laufzeit brauchen, enden auf `.mac.test.ts`; sie gelten erst als grün, wenn `npm run test:mac` grün war.
- **Versionen exakt pinnen.** Abhängigkeiten ohne `^` oder `~`.
- **Configs selbstdokumentierend.** YAML-Beispiele erklären jedes Feld per Inline-Kommentar.
- Arbeit auf Branches, Änderungen per Pull Request.
