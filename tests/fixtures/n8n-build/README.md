Platzhalter für Softwaretests des Runners (A7, C.4/R3a und R3b). Kein Suiteinhalt, kein A7-Workflow der Suite.

- `workflow-ok.json`: minimaler Webhook → HTTP-Request-Workflow (GET `__T01_SERVICES_BASE_URL__/search` mit Credential `t01-services`).
- `workflow-kaputt.json`: ungültige Struktur.
- `allowed-nodes.json`: Allowlist im Vertragsformat.
- `cases.json`: zwei Fälle im Vertragsformat (`cases_version` 1).
- `fixture-server.mjs`: Platzhalter-Fixtureserver nach Vertrag (Dienst mit Bearer-Token, Steuerport nur lokal, Protokoll, Store).
