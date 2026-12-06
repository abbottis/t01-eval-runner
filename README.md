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
| v0.1.2 | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie v0.1.1; neu: optionaler Aufschlag je Request in der Inputschätzung (`model.tokenizer_offset`), Profile ohne das Feld verhalten sich wie v0.1.1 |
| v0.1.1 (aadeb96) | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | `check:runner` der Suite und Laden im Lock-Modus gegen den `git archive`-Export des Suite-Tags |
| v0.1.0 (9b31c30) | `t01-praxis-eval` v0.1.0 (a2fe3a7) | b02c6bf9… | wie oben; Startregel rechnete Judge-Preisstaffeln zu hoch (behoben in v0.1.1) |
