# t01-eval-runner

Ausführungssoftware für T01 Praxis-Eval: CLI, lokaler Modell-Proxy, Kostenkontrolle, Provideradapter, Pi-/n8n-Anbindung und Berichtserzeugung.

Die Testsuite (Aufgaben, Quellen, Rubriken, Referenzen) liegt getrennt in `t01-praxis-eval` und wird nur über Manifest und Lockfile geladen.

- Stand und Abnahme: [`SPEC.md`](SPEC.md)
- Entwicklung: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- Beispielprofil: [`config/candidate-example.yaml`](config/candidate-example.yaml)

**Stand:** Etappe D (erster veröffentlichter Screen). Alle sieben Aufgaben laufen mit echten Modellen über OpenRouter; Abnahmestand je Test in [`SPEC.md`](SPEC.md).

## Kompatibilität (Konzept 12.4)

| Runner | Suite | Lockfile (package_sha256) | Geprüft |
|---|---|---|---|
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
