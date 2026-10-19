# SPEC – t01-eval-runner

Maßgeblich ist `t01-praxis-eval-konzept-v1.4.md` (Hauptteil). Dieses Dokument ordnet das Konzept der Software zu und hält den **nachgewiesenen** Stand fest. Planungsziele und Nachweise sind getrennt: Ein Abnahmetest gilt erst als erfüllt, wenn ein benannter automatischer Test im Repo ihn prüft und grün ist.

## Etappen (Konzept 14.1)

| Etappe | Inhalt | Stand |
|---|---|---|
| A | Manifestvertrag, Lockfile, Profil, Proxy mit Reservierung, Tokenizerfaktor, Preis-/Usage-Normalisierung, Kostenbuch, Netzisolation, ein Pi-Aufruf über den Proxy, Offline-Bericht (JSON, CSV, Markdown). Zuerst simulierte Antworten, danach echte kleine Anschlussprüfung. | in Arbeit |
| B | A1 (n8n), A2 (Pi + Rechentools), A6 (Container) durchgängig | offen |
| C | A3, A4, A5, A7, Grader-Kalibrierung, SVG/PNG/HTML | offen |
| D | Screen veröffentlichen, dann Verify | offen |

### Etappe A in Schritten

| Schritt | Ort | Inhalt | Stand |
|---|---|---|---|
| A.1 | Cloud | Gerüst, Verträge (`contracts/`), Lade- und Prüflogik für Suite, Lockfile, Profil | umgesetzt, Tests grün |
| A.2 | Cloud | Proxy, Budgetwächter, Kostenbuch (`node:sqlite`), OpenRouter-Adapter gegen simulierten Provider, Offline-Bericht | offen |
| A.3 | MacBook | Setup-Skript, Container-Netzisolation, Pi-SDK (gepinnt) über den Proxy, weiterhin simuliert | offen |
| A.4 | MacBook | Echte Anschlussprüfung mit begrenztem Key, Entwicklungsbudget höchstens 2 EUR, nur nach ausdrücklicher Freigabe | offen |

## Abnahmetests (Konzept 14.2) → Nachweis

Status: `offen` · `teilweise` (Teilaspekt automatisch geprüft) · `erfüllt` (vollständig automatisch geprüft).

| Nr. | Kurzform | Etappe | Status | Nachweis |
|---:|---|---|---|---|
| 1 | Ein Befehl startet alle sieben Aufgaben | C | offen | |
| 2 | Modellwechsel ohne n8n-Nodes zu ändern | B | offen | |
| 3 | Zu teure Konfiguration vor Kandidatenrequest abgelehnt | A | offen | |
| 4 | Kandidat, Judge, n8n können Proxy nicht umgehen | A/B | offen | |
| 5 | Ausstehender Request bleibt reserviert, kein doppelter Budgetraum | A | offen | |
| 6 | Simulierter Zeitabbruch schreibt vollständigen Teilbericht | A | offen | |
| 7 | Streaming-Usage einmal, Cache/Reasoning nicht doppelt | A | offen | |
| 8 | Rechenbeispiele 7.3 und Tarif pro Token korrekt | A | offen | |
| 9 | Kostenberechnung offline ohne LLM | A | offen | |
| 10 | Ungültige Graderantwort / Judgebudget leer → vorläufig | C | offen | |
| 11 | n8n-Startsignal ≠ fertige Redaktion | B | offen | |
| 12 | Kaputter Workflow/Bugpatch fällt am Endzustand durch | B/C | offen | |
| 13 | `not_run`, Fehlschlag, Infrastrukturfehler unterscheidbar | A | offen | |
| 14 | Kein Auflade-, Fallback- oder Budgeterhöhungsweg | A | offen | |
| 15 | JSON, CSV, Markdown, SVG, PNG, `report.html` automatisch | A (Tabellen) / C | offen | |
| 16 | Neuauswertung aus Rohdaten ohne Inference | A | offen | |
| 17 | Pflichtartikel/Quellenmatrix nicht als Statusprosa | B | offen | |
| 18 | Streaming-Snapshots nicht mehrfach als Kommunikation | A | offen | |
| 19 | Timeout/abgeschnitten → kein Kürzebonus | C | offen | |
| 20 | Stufen-, Aufgaben-, Wellenzeit unterscheidbar | A/B | offen | |
| 21 | Zwei Berichtsbereiche, kein Gesamtsieger | C | offen | |
| 22 | Gute/falsche Referenzartefakte korrekt unterschieden | C | offen | |
| 23 | Diagramme = Datensatz, fehlend ≠ null | C | offen | |
| 24 | Direkter Provideraufruf aus Arbeitsumgebung schlägt fehl | A (Mac) | offen | |
| 25 | Pi-Retries/Kompaktierung als eigene Kostenbuchzeilen | A (Mac) | offen | |
| 26 | Abgebrochener Stream ohne Usage bleibt `pending`, Nachführung | A | offen | |
| 27 | Native Inputusage gegen Reservierung geprüft | A | offen | |
| 28 | A7-Validatoraufrufe protokolliert, max. 5 | C | offen | |
| 29 | Zwei Judges exakt 1:1, `pending_review` | C | offen | |
| 30 | Screen-Bericht ohne Profilvergleich | C/D | offen | |
| 31 | Verify ohne Screen stoppt; Restprognose ×2×1,5 | A (Rechnung) / D | offen | |
| 32 | SVG/HTML ohne Skripte und Netzressourcen | C | offen | |
| 33 | Referenzrenderer, lesbare PNGs | C | offen | |
| 34 | `report.html` offline vollständig | C | offen | |
| 35 | Deterministisches Rendern | C | offen | |
| 36 | A2–A7 können Referenzen/Runnerzugänge nicht lesen; Agent kann Trialzuordnung nicht wechseln | A (Mac) | offen | |
| 37 | Thinking-Toolzyklus bewahrt Reasoning-Metadaten | A (A.4) | offen | |
| 38 | Jede Providerrequest-ID genau einmal; kein automatisches Erneuern | A | offen | |
| 39 | Offene Judgeurteile sichtbar, keine endgültige Quote | C | offen | |
| 40 | Neue Judgeversion ohne Auftrag → keine bezahlte Nachbewertung | C | offen | |
| 41 | Kanonische Aufgaben nur in der Suite; kompatible Version ohne Runneränderung; inkompatibel stoppt | A | teilweise | `tests/acc-41-42-suite-contract.test.ts` (Laden, Versionsprüfung, Prüfsummen). „Stopp vor API-Kosten“ wird nachgewiesen, sobald der Startablauf existiert. |
| 42 | Ergebnismanifest mit Suite-/Runner-Stand, kein `latest` | A | teilweise | `tests/acc-41-42-suite-contract.test.ts` (Lockfile ohne beweglichen Stand, Paketbindung). Ergebnismanifest folgt in A.2. |
| 43 | Runner-Tests und Suite-Tests getrennt, keine bezahlte Runde in CI | A | offen | Regel in `CONTRIBUTING.md`; CI noch nicht eingerichtet |
| 44 | 0/2-Konflikt auf entscheidendem Kriterium → `criterion_conflict` | C | offen | |
| 45 | Pilotdoku vergleicht Judges mit menschlichen Urteilen | C | offen | |

## Festlegungen in der Software

- **Suitepaket-Prüfsumme:** `sha256` über alle Dateien (ohne `.git`, `node_modules`, Symlinks), sortiert nach POSIX-Pfad, je Zeile `<pfad>\0<sha256 der datei>\n`. Implementierung: `src/suite/package-hash.ts`. Die Suite muss dasselbe Verfahren für ihr Lockfile verwenden.
- **Verträge:** maßgeblich sind die Zod-Schemata in `contracts/*.ts`. `contracts/json/` enthält daraus erzeugte JSON-Schemata für die Suite (`npm run contracts:export`). Regeln über mehrere Felder (z. B. Summe der Teilbudgets) stehen nur im Runner.
- **Ungesperrte Suite:** nur mit ausdrücklichem Entwicklungsmodus; das Ergebnis trägt dann `dev_unreleased`.
- **Presets:** Das Profil enthält vorerst Experiment- und Budgetwerte wie im Konzeptbeispiel 3.3. Laut Konzept 12.2 gehören Aufgabenhüllen und Presets in die Suite; die Zusammenführung folgt, sobald das Suite-Repo existiert.

## Offene Punkte

1. **Runner privat vs. Konzept 12.4 (vor Etappe D klären):** Der Runnerstand hinter veröffentlichten Ergebnissen muss nachvollziehbar zugänglich sein (auch Abnahmetest 42 und 14.3). Das Repo ist auf Wunsch des Betreibers privat. Lösung vor der ersten Veröffentlichung festlegen, z. B. öffentliches Release-Archiv des verwendeten Stands.
2. **`node:sqlite`** ist in Node 22 als experimentell markiert. Zugriff nur über eine schmale Schnittstelle in `src/accounting/`, damit ein Wechsel auf `better-sqlite3` ohne Umbau möglich bleibt.
3. **Suite-Repo** `t01-praxis-eval` existiert noch nicht; wird in einem eigenen Thread angelegt, wenn Etappe B ansteht.
