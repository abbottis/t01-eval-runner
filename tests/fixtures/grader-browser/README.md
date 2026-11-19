Platzhalter für Softwaretests des Runners (Grader-Image `browser`, C.4/R2). Kein Suiteinhalt.
`graders/browser-probe.mjs` lädt eine Seite aus `/artifacts` über einen eigenen statischen Server auf 127.0.0.1,
führt einen axe-Scan aus und meldet Versionen, Netzversuche und Speicherspitze.
