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
| A.3 | MacBook | Setup-Skript, Container-Netzisolation, Pi-SDK (gepinnt) über den Proxy, weiterhin simuliert | umgesetzt, Tests grün (nur simuliert; `npm run test:mac` mit OrbStack) |
| A.4 | MacBook | Echte Anschlussprüfung mit begrenztem Key, Entwicklungsbudget höchstens 2 EUR, nur nach ausdrücklicher Freigabe | Lauf 1 (2026-10-20 18:33 UTC): Trial `failed`, Experimentstopp nach Request 1 (Input unterschätzt). Lauf 2 (18:49 UTC, nach Korrekturen 4, 9, 10): Trial `passed` (`summe.txt` = 12), 4 Requests, alle `settled`/`measured`, 0 USD; Input nativ/Schätzung 1164/1406, 1335/1739, 1452/2025, 1547/2238; Output 59/75/60/39, Reasoning 0/41/0/0; Summen im Bericht stimmen mit dem Kostenbuch überein; Abgleich über `/generation` für 3 von 4 Generationen identisch (Tokens, Cache, Kosten), die erste lieferte 4× HTTP 404. Schlüssel in keiner Datei unter `runs/` oder im Repo. **Abgeschlossen (Entscheidung Tobias, 2026-10-20):** Kette, Kostenbuch und Bericht stimmig; der fehlende Abgleich der ersten Generation (Punkt 10) bleibt offen und wird mit der Teststeuerung gelöst. Abnahmetest 37 ist damit nicht nachgewiesen. |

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
| 24 | Direkter Provideraufruf aus Arbeitsumgebung schlägt fehl | A (Mac) | teilweise | `tests/acc-24-network-isolation.mac.test.ts` (Pi-Arbeitscontainer: openrouter.ai per Name und eine IP nicht erreichbar, simulierter Provider auf dem Host nicht direkt erreichbar; Proxy über die Weiterleitung erreichbar, ohne Trial-Token abgelehnt). n8n-Umgebung (A1, A7) folgt in Etappe B. |
| 25 | Pi-Retries/Kompaktierung als eigene Kostenbuchzeilen | A (Mac) | erfüllt | `tests/acc-25-pi-retries.test.ts` (Pi 1.3.0 gegen simulierten Provider: 503 und Retry als zwei Zeilen, Retry über dem Requestlimit erreicht den Provider nicht, keine HTTP-Retries in pi-ai, Kompaktierungsaufruf als eigene Zeile). Automatische Kompaktierung ist abgeschaltet; geprüft ist der ausdrücklich ausgelöste Aufruf. Siehe offener Punkt 6. |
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
| 36 | A2–A7 können Referenzen/Runnerzugänge nicht lesen; Agent kann Trialzuordnung nicht wechseln | A (Mac) | teilweise | `tests/acc-proxy.test.ts` (Modell aus dem Request wird ignoriert; Zugangsdaten an Trial gebunden), `tests/acc-36-filesystem-isolation.mac.test.ts` (nur eigenes Trial-Verzeichnis gemountet, kein Docker-Socket; Kostenbuch, Runner-Repo, Host-Pfade und anderes Trial nicht lesbar; keine Schlüssel in der Umgebung; nicht-root, keine Capabilities, read-only rootfs; Aufräumen), `tests/pi-container.mac.test.ts` (Pi-read-Tool erreicht das Kostenbuch nicht). Mit echten Aufgaben und Referenzen aus der Suite (A2–A7) und für n8n (A7) erneut nachzuweisen. |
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
- **Arbeitsumgebung (A.3):** je Trial ein Container in einem internen Docker-Netz (`--internal`) plus Weiterleitungs-Container (`alpine/socat`, per Digest gepinnt), der nur zu `host.docker.internal:<Proxyport>` weiterleitet; im Container erreichbar als `http://proxy:8080/v1` (`T01_PROXY_URL`). Mount nur des Trial-Verzeichnisses unter `/work`; uid 1000, read-only rootfs, tmpfs `/tmp`, `--cap-drop ALL`, `no-new-privileges`, Limits für Prozesse, Speicher und CPU. Alle Ressourcen tragen das Label `t01.sandbox` und den Präfix `t01-`. Implementierung: `src/sandbox/`. Images: `src/sandbox/images.ts`.
- **Pi (A.3):** `@earendil-works/pi-coding-agent` 1.3.0 (Nachfolger von `@mariozechner/pi-coding-agent`, dort 8 bekannte hohe Schwachstellen), exakt gepinnt. Session, Einstellungen, Zugangsdaten und Modellkatalog nur im Speicher; eigener ResourceLoader ohne Extensions (damit kein MCP/Codemode), Skills, Prompt-Templates und Kontextdateien; Tools nur `read`, `bash`, `edit`, `write`, ausgeführt per `docker exec` im Arbeitscontainer. Modell ist ein Custom Provider mit Base-URL des lokalen Proxys und Trial-Token. Kompaktierung aus, HTTP-Retries in pi-ai aus, Session-Retries begrenzt (Standard 1), Installationstelemetrie aus. Implementierung: `src/pi/trial-session.ts`.
- **Presets:** Das Profil enthält vorerst Experiment- und Budgetwerte wie im Konzeptbeispiel 3.3. Laut Konzept 12.2 gehören Aufgabenhüllen und Presets in die Suite; die Zusammenführung folgt, sobald das Suite-Repo existiert.

## Offene Punkte

1. **Runner privat vs. Konzept 12.4 (vor Etappe D klären):** Der Runnerstand hinter veröffentlichten Ergebnissen muss nachvollziehbar zugänglich sein (auch Abnahmetest 42 und 14.3). Das Repo ist auf Wunsch des Betreibers privat. Lösung vor der ersten Veröffentlichung festlegen, z. B. öffentliches Release-Archiv des verwendeten Stands.
2. **`node:sqlite`** ist in Node 22 als experimentell markiert. Zugriff nur über eine schmale Schnittstelle in `src/accounting/`, damit ein Wechsel auf `better-sqlite3` ohne Umbau möglich bleibt.
3. **Suite-Repo** `t01-praxis-eval` existiert noch nicht; wird in einem eigenen Thread angelegt, wenn Etappe B ansteht.
4. **Inputschätzung bei sehr kleinen Requests:** Die Regel aus Konzept 7.4 Punkt 5 stoppt das Experiment, sobald der native Input über der Schätzung liegt. Provider zählen pro Nachricht Formatierungstokens hinzu, die o200k_base über das JSON nicht sieht; bei sehr kurzen Prompts kann der Faktor 1,5 deshalb zu knapp sein. Das wird in A.4 mit echten Antworten geprüft, bevor der Faktor festgelegt wird. **Gemessen in A.4 (2026-10-20):** erster Pi-Request mit Systemprompt und vier Tooldefinitionen: Schätzung 1076 (Faktor 1,5), nativ 1164 Tokens (`minimax/minimax-m3.1-flash:free`) → Experiment regelgerecht gestoppt (Abnahmetest 27 greift real). Faktor bzw. Aufschlag je Nachricht/Tool vor dem nächsten Lauf festlegen. **Korrektur (2026-10-20, freigegeben):** Faktor 1,5 und Stoppregel bleiben. Neu ist ein fester Aufschlag vor dem Faktor: 10 Referenztokens je Nachricht, 50 je Tooldefinition (`INPUT_OVERHEAD_PER_MESSAGE`, `INPUT_OVERHEAD_PER_TOOL` in `src/accounting/tokenizer.ts`). Herleitung: fehlend waren 1164 / 1,5 − 717 = 59 Referenztokens bei 2 Nachrichten und 4 Tools; mit Aufschlag (717 + 20 + 200) × 1,5 = 1406, rund 21 % über nativ. Kalibrierung an genau einem Messpunkt (eine Route, ein Requesttyp), daher vorläufig; mit weiteren Messungen nachkalibrieren. Nachweis: `tests/input-estimate.test.ts` (Nachbau des ersten Pi-Requests: ohne Aufschlag unter 1164, mit Aufschlag mindestens 15 % darüber). **Lauf 2 mit Aufschlag:** alle vier Schätzungen über nativ (1406/1164, 1739/1335, 2025/1452, 2238/1547; +21 % bis +45 %), kein Stopp. Weiterhin nur eine Route und ein Requesttyp.
5. **Begrenzung von Output plus Reasoning** über `max_tokens` ist für jede Route erst mit echter Antwort nachweisbar (Konzept 3.1, Abnahmetest 37). Bis dahin gilt sie als unbelegt.
6. **Offener 5xx-Request und Retry (entschieden 2026-10-20, Tobias: Variante a; umgesetzt):** Ein Fehlerstatus des Providers ohne Usage bleibt nach Konzeptregel `pending` und behält seine volle Reservierung (auch Output = gesendetes `max_tokens`); die Proxy-Regel bleibt unverändert. Damit ein Retry Platz hat, fragt Pi je Request höchstens einen Teil des Trial-Outputrahmens an: Pflichtwert `trialMaxOutputTokens`, Höchstwert je Request explizit oder Standardanteil `PI_MAX_TOKENS_SHARE` = 25 % (16 000 → 4000); ein Wert ≥ Trialrahmen stoppt vor dem ersten Request. Implementierung: `src/pi/trial-session.ts`; Nachweis: `tests/pi-session.test.ts` (Standardanteil, Ablehnung ohne Request), `tests/acc-25-pi-retries.test.ts` (Retry nach 503 mit Standardanteil). Als Profilfeld im Vertrag (`contracts/profile.ts`) noch nicht abgebildet; folgt mit der Teststeuerung.
7. **Pi-Tools, Reste auf dem Host:** Das bash-Tool legt bei abgeschnittener Ausgabe die vollständige Ausgabe in einer temporären Datei auf dem Host ab und nennt deren Pfad dem Modell (lesen kann es sie aus dem Container nicht). Das read-Tool prüft vor dem Lesen Pfadvarianten (Unicode, Anführungszeichen) per Dateizugriff auf dem Host; gelesen wird immer im Container. Beides ist Pi-intern und nicht konfigurierbar; vor Etappe B bewerten.
8. **Container-Laufzeit:** Nachgewiesen mit OrbStack (Docker 29.8.2). Die Weiterleitung nutzt `host.docker.internal` mit `host-gateway`; der Proxy lauscht auf `127.0.0.1`. Docker Desktop und Colima sind nicht geprüft.
9. **Thinking-Parameter von Pi (A.4 gemessen; Korrektur umgesetzt, auf der Route noch unbelegt):** Im A.4-Lauf sendete Pi `reasoning_effort` und `store`; der Proxy entfernte beides, die Thinking-Stufe erreichte OpenRouter nicht. Jetzt (`applyThinking` in `src/proxy/params.ts`, Proxy-Option `thinking` aus dem Profil): `standard` mit `thinking_effort` im Profil → `reasoning.effort` = Profilwert (Vorrang vor dem Request); `standard` ohne Profil-Effort → `reasoning_effort` des Clients wird zu `reasoning.effort`; ohne Angabe wird nichts gesendet (Route entscheidet); `off` → der Proxy sendet keine Reasoning-Felder des Clients. `store` bleibt gefiltert. Jede Übersetzung steht in `dropped_params`. Nachweis gegen den simulierten Provider: `tests/proxy-thinking.test.ts`. Offen: Ob `off` auf einer Route Reasoning tatsächlich abschaltet (ohne explizites Abschaltfeld) und ob `reasoning.effort` wirkt, ist erst mit echter Antwort belegbar (Abnahmetest 37). **Lauf 2:** Der Proxy hat in allen vier Requests `reasoning_effort` (Pi: medium) zu `reasoning.effort` übersetzt (Vermerk in `dropped_params`). Reasoning-Tokens: 0, 41, 0, 0. Ob die Stufe die Menge beeinflusst, zeigt ein einzelner Lauf nicht; Wirkung weiterhin unbelegt. Der Toolzyklus mit Reasoning lief durch; ob Reasoning-Metadaten über Toolaufrufe erhalten bleiben (Abnahmetest 37), ist nicht geprüft.
10. **Abgleich über `/generation` (A.4, gemessen):** Für die einzige Generation des Laufs lieferte `/generation` in vier Versuchen über rund 10 s keine auswertbare Antwort. Die Kostenbuchzeile stützt sich daher allein auf die Usage im Stream (`cost` = 0, `measured`). Ursache (Verzögerung, Verhalten bei `:free`-Modellen, Antwortformat) ist ungeklärt; der HTTP-Status wurde nicht protokolliert. Vor dem nächsten Lauf Status und Antwortform im Abgleich mitschreiben. **Korrektur umgesetzt:** `src/cli/dev-anschluss.ts` schreibt je Abrufversuch HTTP-Status, Content-Type und Antwortform (nur Feldnamen und Typen, keine Werte) nach `abgleich.json`; `summary.json` nennt die Status. Ursache weiterhin offen bis zum nächsten Lauf. **Lauf 2:** Für 3 von 4 Generationen antwortete `/generation` sofort mit HTTP 200 (`data`-Objekt mit `native_tokens_*`, `total_cost`), Tokens, Cache-Tokens und Kosten identisch mit dem Kostenbuch. Die jeweils erste Generation des Laufs lieferte in beiden Läufen 4× HTTP 404 (`error`-Objekt) über rund 10 s. Ursache offen (z. B. verzögerte Bereitstellung der ersten Generation); nächster Schritt: längeres Abrufintervall oder spätere Nachführung. Kein Hindernis für den Abschluss von A.4 (Entscheidung Tobias, 2026-10-20); Lösung mit der Teststeuerung.
11. **Pi wiederholt nach Proxy-Stopp (A.4, gemessen):** Nach dem Experimentstopp lehnte der Proxy den zweiten Request mit HTTP 429 (`experiment_halted`) ab; Pi wertete das als wiederholbar und versuchte es einmal erneut (ebenfalls abgelehnt, ohne Provider, ohne Kostenbuchzeile). Unschädlich für Kosten, verlängert aber die Laufzeit; Status für Stopps (z. B. 402/403 statt 429) prüfen.
12. **Thinking `off` ist keine nachgewiesene Abschaltung:** Konzept 3.4: „Ausgeblendeter Reasoningtext ist keine Abschaltung.“ Der Proxy lässt bei `off` nur die Reasoning-Felder des Clients weg; ob die Route dann ohne Reasoning antwortet, ist offen. Vor einem Non-Thinking-Experiment klären, wie die Route Reasoning ausdrücklich abschaltet (Routendokumentation, Anschlussprüfung nach Konzept 3.1), und ein Profil ohne belegbare Abschaltung als Konfigurationsfehler behandeln statt zu raten.
