# t01-eval-runner

Ausführungssoftware für den T01 Praxis-Eval auf [t01.li](https://t01.li): Sprachmodelle bearbeiten sieben Arbeitsaufgaben, der Runner misst Kosten, Laufzeit und Ergebnis und erzeugt den Bericht.

Die Aufgaben, Quellen, Rubriken und Referenzen liegen getrennt in [`t01-praxis-eval`](https://github.com/abbottis/t01-praxis-eval). Der Runner lädt sie nur über Manifest und Lockfile mit Prüfsumme. Die Suite wird mit dem ersten Bericht öffentlich.

## Aufbau

- **Proxy:** einziger Modellzugang für Kandidaten und Judges. Er reserviert Budget vor jedem Request, setzt Limits durch und führt das Kostenbuch.
- **Isolation:** Jeder Versuch läuft in eigenen Containern. Sie erreichen den Proxy und die freigegebenen Testdaten, sonst nichts. Der API-Key bleibt im Proxy.
- **Bewertung:** Technische Kriterien prüfen feste Programme. Inhaltliche Kriterien bewerten zwei Judges mit gleichem Gewicht.
- **Bericht:** Markdown, HTML, CSV, JSON, SVG und PNG aus den Rohdaten des Laufs.

## Ergebnisse nachvollziehen

Jeder veröffentlichte Bericht nennt Runner-Version, Suite-Version und die Prüfsumme des Suite-Pakets. Die Tabelle unter [Kompatibilität](#kompatibilität-konzept-124) zeigt, welche Stände zusammengehören.

Code und Tests lassen sich ohne API-Key prüfen. Nötig ist Node 22 ab 22.13:

```sh
git clone https://github.com/abbottis/t01-eval-runner.git
cd t01-eval-runner
npm ci
npm run check
```

Aus dem vollständigen Laufordner lässt sich ein Bericht neu erzeugen, ohne Modell- und Netzaufruf:

```sh
npm run report -- --run <laufordner>
```

## Eigener Lauf

**Ein eigener Lauf verursacht API-Kosten.** Das Budget steht im Profil. Der Runner startet nicht, wenn das Restlimit des Keys darunter liegt oder die Suite nicht zum Lockfile passt.

Nötig sind zusätzlich eine Container-Laufzeit (geprüft mit OrbStack unter macOS), ein OpenRouter-Key mit Kreditlimit, die Suite als Export des Release-Tags und deren Lockfile aus dem Release. Das Profil beruht auf [`config/candidate-example.yaml`](config/candidate-example.yaml).

```sh
npm run setup:grader-images
npm run eval -- --profile <profil.yaml> --suite <suite-export> --lock <suite.lock.json> \
  --key-file <env-datei> --fx-eur-per-usd <kurs> --fx-source "<quelle>" --fx-date <JJJJ-MM-TT>
```

Sprachmodelle antworten nicht jedes Mal gleich. Ein eigener Lauf kann deshalb andere Ergebnisse liefern.

## Bekannte Meldungen von `npm audit`

Stand 27.12.2026 meldet `npm audit` acht Pakete. Sie gehören zu Pi 1.3.0 und Vitest. Die Versionen bleiben für die laufende Testreihe unverändert, damit alle Modelle unter gleichen Bedingungen laufen.

## Dokumente

- Stand und Abnahme: [`SPEC.md`](SPEC.md). Pfade unter `/mnt/project-files/` und genannte Pläne sind interne Arbeitsdokumente und nicht Teil des Repos.
- Entwicklung: [`CONTRIBUTING.md`](CONTRIBUTING.md)

## Lizenz

Der Code steht unter der [MIT-Lizenz](LICENSE), auch in den früheren Versionen ohne Lizenzdatei. Die Schrift IBM Plex Sans steht unter der SIL Open Font License 1.1 (`assets/fonts/LICENSE.txt`).

## Kompatibilität (Konzept 12.4)

| Runner | Suite | Lockfile (package_sha256) | Geprüft |
|---|---|---|---|
| v0.4.0 | `t01-praxis-eval` v0.2.0 (in Arbeit, Schnittstelle 2) | folgt mit dem Suite-Release | **Testbedingungen geändert** (Konzept 1.7): Die Kandidaten kennen die Limits jeder Aufgabe (Rahmenprompt und Standzeile an jedem Werkzeugergebnis). Ein Versuch am Aufgabenlimit wird vollständig bewertet und zählt nicht als bestanden („Limit erreicht“). Code des Kandidaten läuft zur Bewertung in einem eigenen Container ohne Netz und ohne Sollwerte (`graders[].execution`, verlangt `runner_api: 2`). Der Bericht zählt Antworten am Höchstwert je Antwort und nennt Funde des Arbeitsordner-Schutzes. Ergebnisse bis v0.3.5 sind damit nicht vergleichbar, Screens bis v0.3.5 nicht fortsetzbar. Suiten für Schnittstelle 1 lädt v0.4.0 weiterhin. Softwaretests simuliert; `npm run test:mac` mit Docker steht aus |
| v0.3.5 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.3.4 (Trialpfad byte-gleich); neu: Vor jedem Graderaufruf werden Symlinks, die nicht im Arbeitsordner enden, und Sonderdateien aus dem Arbeitsordner entfernt und in `artifact-guard.json` protokolliert (`src/grading/artifact-guard.ts`). Für Arbeitsordner ohne solche Einträge ändert sich nichts; die acht Etappe-D-Läufe enthalten keine |
| v0.3.4 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.3.3 (Trialpfad byte-gleich); neu: `npm run grade-aborted` prüft den Arbeitsstand abgebrochener Trials nachträglich technisch (ohne Judges, ohne Kosten), der Bericht weist ihn getrennt aus; Status und Quoten unverändert |
| v0.3.3 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.3.2 (Trialpfad byte-gleich); nur Berichte: Verify-Diagramme mit einem Punkt je Versuch, Median und Spanne; Erfolgsquote zählt abgebrochene Trials mit |
| v0.3.2 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.3.1 (Trialpfad byte-gleich); nur Berichte: menschliche Prüfungen gelten für alle Zählungen, Screen-Berichte enthalten nach einem Verify nur den eigenen Lauf; Berichte früherer Läufe mit `npm run report` neu erzeugbar |
| v0.3.1 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.3.0 (Trialpfad byte-gleich); neu: Folgeabrechnung mit `settle-open` (`settlement-2.json` …), Verify-Tabelle ohne Median bei offenen Kosten, Budgetabbrüche gekennzeichnet; Berichte von v0.3.0 mit `npm run report` neu erzeugbar |
| v0.3.0 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.2.0 (Trialpfad byte-gleich, `tests/trial-path-v020.test.ts`); neu: Preset `verify` setzt Screens von v0.2.0 oder v0.3.0 fort (`--preset verify --experiment <id>`), Schlussabrechnung offener Requests aus dem Key-Verbrauch (`npm run settle-open`, Konzept 1.6 Entwurf, 7.4 Punkt 6), Verify-Bericht je Profil |
| v0.2.0 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | **Inputschätzung geändert** (Konzept 1.5, 7.4 Punkt 2): Die inkrementelle Schätzung entscheidet immer, auch im Lock-Modus, mit 256 Token Sicherheitszuschlag je Fortsetzung; die volle wird nur protokolliert; `--estimate-gate` entfällt. Ergebnisse von v0.1.x sind bei Inputlimits nicht direkt vergleichbar. Profile unverändert gültig |
| v0.1.4 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.1.3; neu: Mindest-Output der Kostenreservierung je Kandidatenrequest (`model.output_reserve_tokens`, Profile ohne das Feld wie v0.1.3), Kennzeichnung von Antworten über `max_tokens`, Trial über seinem Outputrahmen endet ohne Bewertung (`output_limit`) |
| v0.1.3 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.1.2 (Schätzung, Reservierung, Limits unverändert); neu: inkrementelle Inputschätzung im Schattenbetrieb protokolliert, abgelehnte Reservierungen im Kostenbuch (`rejections`), Begründung von Limitabbrüchen im Bericht, `npm run estimate-report`; `--estimate-gate incremental` nur mit `--dev` |
| v0.1.2 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.1.1; neu: optionaler Aufschlag je Request in der Inputschätzung (`model.tokenizer_offset`), Profile ohne das Feld verhalten sich wie v0.1.1 |
| v0.1.1 (aadeb96) | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | `check:runner` der Suite und Laden im Lock-Modus gegen den `git archive`-Export des Suite-Tags |
| v0.1.0 (9b31c30) | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie oben; Startregel rechnete Judge-Preisstaffeln zu hoch (behoben in v0.1.1) |
