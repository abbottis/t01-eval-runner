# t01-eval-runner

Ausführungssoftware für T01 Praxis-Eval: CLI, lokaler Modell-Proxy, Kostenkontrolle, Provideradapter, Pi-/n8n-Anbindung und Berichtserzeugung.

Die Testsuite (Aufgaben, Quellen, Rubriken, Referenzen) liegt getrennt in `t01-praxis-eval` und wird nur über Manifest und Lockfile geladen.

- Stand und Abnahme: [`SPEC.md`](SPEC.md)
- Entwicklung: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- Beispielprofil: [`config/candidate-example.yaml`](config/candidate-example.yaml)

**Stand:** Etappe A, Schritt 2. Proxy, Budgetwächter und Kostenbuch sind gegen einen simulierten OpenRouter getestet. Es gab noch keinen echten Modellaufruf und es gibt keine Messwerte.
