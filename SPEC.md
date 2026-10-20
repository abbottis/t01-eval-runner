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
| A.2 | Cloud | Proxy, Budgetwächter, Kostenbuch (`node:sqlite`), OpenRouter-Adapter gegen simulierten Provider, Offline-Bericht | umgesetzt, Tests grün (nur simuliert) |
| A.3 | MacBook | Setup-Skript, Container-Netzisolation, Pi-SDK (gepinnt) über den Proxy, weiterhin simuliert | offen |
| A.4 | MacBook | Echte Anschlussprüfung mit begrenztem Key, Entwicklungsbudget höchstens 2 EUR, nur nach ausdrücklicher Freigabe | offen |

## Abnahmetests (Konzept 14.2) → Nachweis

Status: `offen` · `teilweise` (Teilaspekt automatisch geprüft) · `erfüllt` (vollständig automatisch geprüft).

| Nr. | Kurzform | Etappe | Status | Nachweis |
|---:|---|---|---|---|
| 1 | Ein Befehl startet alle sieben Aufgaben | C | offen | |
| 2 | Modellwechsel ohne n8n-Nodes zu ändern | B | offen | |
| 3 | Zu teure Konfiguration vor Kandidatenrequest abgelehnt | A | teilweise | `tests/acc-03-31-preflight.test.ts` (Screen-Startregel), `tests/acc-proxy.test.ts` (Proxy lehnt vor dem Senden ab). Einbindung in den Startbefehl folgt mit der Teststeuerung. |
| 4 | Kandidat, Judge, n8n können Proxy nicht umgehen | A/B | offen | |
| 5 | Ausstehender Request bleibt reserviert, kein doppelter Budgetraum | A | erfüllt | `tests/acc-proxy.test.ts` (gleichzeitige Requests, offener Request auch für zweiten Prozess) |
| 6 | Simulierter Zeitabbruch schreibt vollständigen Teilbericht | A | offen | |
| 7 | Streaming-Usage einmal, Cache/Reasoning nicht doppelt | A | erfüllt | `tests/acc-proxy.test.ts` (drei Usage-Snapshots, Reasoning als Teil des Outputs, doppelte Abrechnung ignoriert), `tests/acc-08-cost-examples.test.ts` (Cache) |
| 8 | Rechenbeispiele 7.3 und Tarif pro Token korrekt | A | erfüllt | `tests/acc-08-cost-examples.test.ts` |
| 9 | Kostenberechnung offline ohne LLM | A | erfüllt | `tests/acc-08-cost-examples.test.ts`, `tests/acc-09-13-16-report.test.ts` (Bericht mit gesperrtem Netz) |
| 10 | Ungültige Graderantwort / Judgebudget leer → vorläufig | C | offen | |
| 11 | n8n-Startsignal ≠ fertige Redaktion | B | offen | |
| 12 | Kaputter Workflow/Bugpatch fällt am Endzustand durch | B/C | offen | |
| 13 | `not_run`, Fehlschlag, Infrastrukturfehler unterscheidbar | A | teilweise | `contracts/result.ts`, `tests/acc-09-13-16-report.test.ts` (Bericht trennt die Status). Setzen der Status bei Abbruch folgt mit der Teststeuerung. |
| 14 | Kein Auflade-, Fallback- oder Budgeterhöhungsweg | A | teilweise | `tests/acc-proxy.test.ts` (Fallback-/Routingfelder entfernt, ausgeschöpftes Budget bleibt zu, keine Erhöhungsmethode, bestehendes Experiment nicht neu budgetierbar). Für n8n- und Pi-Anbindung erneut prüfen. |
| 15 | JSON, CSV, Markdown, SVG, PNG, `report.html` automatisch | A (Tabellen) / C | offen | |
| 16 | Neuauswertung aus Rohdaten ohne Inference | A | teilweise | `tests/acc-09-13-16-report.test.ts` (Kostenbericht aus Rohdaten, identisch reproduzierbar). Graderdaten folgen. |
| 17 | Pflichtartikel/Quellenmatrix nicht als Statusprosa | B | offen | |
| 18 | Streaming-Snapshots nicht mehrfach als Kommunikation | A | offen | |
| 19 | Timeout/abgeschnitten → kein Kürzebonus | C | offen | |
| 20 | Stufen-, Aufgaben-, Wellenzeit unterscheidbar | A/B | offen | |
| 21 | Zwei Berichtsbereiche, kein Gesamtsieger | C | offen | |
| 22 | Gute/falsche Referenzartefakte korrekt unterschieden | C | offen | |
| 23 | Diagramme = Datensatz, fehlend ≠ null | C | offen | |
| 24 | Direkter Provideraufruf aus Arbeitsumgebung schlägt fehl | A (Mac) | offen | |
| 25 | Pi-Retries/Kompaktierung als eigene Kostenbuchzeilen | A (Mac) | offen | |
| 26 | Abgebrochener Stream ohne Usage bleibt `pending`, Nachführung | A | erfüllt | `tests/acc-proxy.test.ts` (pending, Nachführung über Generation-Endpoint, begrenzte Versuche, ohne ID offen) |
| 27 | Native Inputusage gegen Reservierung geprüft | A | erfüllt | `tests/acc-proxy.test.ts` (Unterschätzung stoppt das Experiment vor weiteren Calls). Siehe offener Punkt 4. |
| 28 | A7-Validatoraufrufe protokolliert, max. 5 | C | offen | |
| 29 | Zwei Judges exakt 1:1, `pending_review` | C | offen | |
| 30 | Screen-Bericht ohne Profilvergleich | C/D | offen | |
| 31 | Verify ohne Screen stoppt; Restprognose ×2×1,5 | A (Rechnung) / D | teilweise | `tests/acc-03-31-preflight.test.ts` (Rechenregel). Ablauf Screen→Verify folgt in Etappe D. |
| 32 | SVG/HTML ohne Skripte und Netzressourcen | C | offen | |
| 33 | Referenzrenderer, lesbare PNGs | C | offen | |
| 34 | `report.html` offline vollständig | C | offen | |
| 35 | Deterministisches Rendern | C | offen | |
| 36 | A2–A7 können Referenzen/Runnerzugänge nicht lesen; Agent kann Trialzuordnung nicht wechseln | A (Mac) | teilweise | `tests/acc-proxy.test.ts` (Modell aus dem Request wird ignoriert; Zugangsdaten an Trial gebunden). Dateisystem-Isolation folgt in A.3. |
| 37 | Thinking-Toolzyklus bewahrt Reasoning-Metadaten | A (A.4) | offen | |
| 38 | Jede Providerrequest-ID genau einmal; kein automatisches Erneuern | A | erfüllt | `tests/acc-proxy.test.ts` (Generation-ID über zwei Prozesse nur einmal; Experiment nicht neu budgetierbar) |
| 39 | Offene Judgeurteile sichtbar, keine endgültige Quote | C | offen | |
| 40 | Neue Judgeversion ohne Auftrag → keine bezahlte Nachbewertung | C | offen | |
| 41 | Kanonische Aufgaben nur in der Suite; kompatible Version ohne Runneränderung; inkompatibel stoppt | A | teilweise | `tests/acc-41-42-suite-contract.test.ts` (Laden, Versionsprüfung, Prüfsummen). „Stopp vor API-Kosten“ wird nachgewiesen, sobald der Startablauf existiert. |
| 42 | Ergebnismanifest mit Suite-/Runner-Stand, kein `latest` | A | teilweise | `tests/acc-41-42-suite-contract.test.ts` (Lockfile), `tests/acc-09-13-16-report.test.ts` (Suite- und Runnerstand im Bericht). Automatisches Auslesen des Runner-Commits folgt mit dem Startbefehl. |
| 43 | Runner-Tests und Suite-Tests getrennt, keine bezahlte Runde in CI | A | offen | Regel in `CONTRIBUTING.md`; CI noch nicht eingerichtet |
| 44 | 0/2-Konflikt auf entscheidendem Kriterium → `criterion_conflict` | C | offen | |
| 45 | Pilotdoku vergleicht Judges mit menschlichen Urteilen | C | offen | |

## Festlegungen in der Software

- **Suitepaket-Prüfsumme:** `sha256` über alle Dateien (ohne `.git`, `node_modules`, Symlinks), sortiert nach POSIX-Pfad, je Zeile `<pfad>\0<sha256 der datei>\n`. Implementierung: `src/suite/package-hash.ts`. Die Suite muss dasselbe Verfahren für ihr Lockfile verwenden.
- **Verträge:** maßgeblich sind die Zod-Schemata in `contracts/*.ts`. `contracts/json/` enthält daraus erzeugte JSON-Schemata für die Suite (`npm run contracts:export`). Regeln über mehrere Felder (z. B. Summe der Teilbudgets) stehen nur im Runner.
- **Ungesperrte Suite:** nur mit ausdrücklichem Entwicklungsmodus; das Ergebnis trägt dann `dev_unreleased`.
- **Geld:** Buchung in ganzen Nano-USD (1e-9 USD). EUR-Grenzen werden mit dem gespeicherten Kurs abgerundet umgerechnet, Reservierungen aufgerundet.
- **Reservierung:** Input = o200k_base über `{messages, tools}` als JSON × Tokenizerfaktor, zum teuersten Inputtarif (Input, Cache-Lesen, Cache-Schreiben); Output = gesendetes `max_tokens`; plus Requestgebühr. Fehlt `max_tokens` oder ist es größer als der Rest des Trials, setzt der Proxy den Rest des Trials.
- **Was gegen Budget und Limits zählt:** abgerechnete Kosten, sonst der reservierte Betrag. `pending` bleibt reserviert, bis eine Schlussabrechnung vorliegt. Abgelehnte Requests erreichen den Provider nicht und erzeugen keine Kostenbuchzeile.
- **Proxy-eigene Felder:** `model`, `models`, `provider`, `route`, `transforms`, `usage`, `user`, `max_completion_tokens` werden nie vom Client übernommen. Unbekannte Felder werden entfernt und im Kostenbuch vermerkt.
- **Presets:** Das Profil enthält vorerst Experiment- und Budgetwerte wie im Konzeptbeispiel 3.3. Laut Konzept 12.2 gehören Aufgabenhüllen und Presets in die Suite; die Zusammenführung folgt, sobald das Suite-Repo existiert.

## Offene Punkte

1. **Runner privat vs. Konzept 12.4 (vor Etappe D klären):** Der Runnerstand hinter veröffentlichten Ergebnissen muss nachvollziehbar zugänglich sein (auch Abnahmetest 42 und 14.3). Das Repo ist auf Wunsch des Betreibers privat. Lösung vor der ersten Veröffentlichung festlegen, z. B. öffentliches Release-Archiv des verwendeten Stands.
2. **`node:sqlite`** ist in Node 22 als experimentell markiert. Zugriff nur über eine schmale Schnittstelle in `src/accounting/`, damit ein Wechsel auf `better-sqlite3` ohne Umbau möglich bleibt.
3. **Suite-Repo** `t01-praxis-eval` existiert noch nicht; wird in einem eigenen Thread angelegt, wenn Etappe B ansteht.
4. **Inputschätzung bei sehr kleinen Requests:** Die Regel aus Konzept 7.4 Punkt 5 stoppt das Experiment, sobald der native Input über der Schätzung liegt. Provider zählen pro Nachricht Formatierungstokens hinzu, die o200k_base über das JSON nicht sieht; bei sehr kurzen Prompts kann der Faktor 1,5 deshalb zu knapp sein. Das wird in A.4 mit echten Antworten geprüft, bevor der Faktor festgelegt wird.
5. **Begrenzung von Output plus Reasoning** über `max_tokens` ist für jede Route erst mit echter Antwort nachweisbar (Konzept 3.1, Abnahmetest 37). Bis dahin gilt sie als unbelegt.
