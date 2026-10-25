/**
 * Container-Images, exakt gepinnt (Tag + Digest). Kein `latest` (CONTRIBUTING: Versionen exakt pinnen).
 * Ein Wechsel ist eine bewusste Änderung mit neuem Digest.
 */

/** Weiterleitung internes Netz → Proxy auf dem Host. Führt nur socat aus. */
export const FORWARDER_IMAGE =
  "alpine/socat:1.8.0.3@sha256:beb4a68d9e4fe6b0f21ea774a0fde6c31f580dde6368939ed70100c5385b015e";

/** Standard-Arbeitsimage für Trials ohne eigene Laufzeit (busybox-Shell). Aufgaben mit Node etc. bringen eigene, ebenso gepinnte Images mit. */
export const DEFAULT_WORK_IMAGE =
  "alpine:3.22.2@sha256:4b7ce07002c69e8f3d704a9c5d6fd3053be500b7f1c69fc0d80990c2ad8dd412";

/** n8n für runtime `n8n` (A1, später A7). Version laut npm-Tag „stable“ am 2026-10-21. */
export const N8N_IMAGE = "n8nio/n8n:2.44.5@sha256:bcb4e4917141f4a5249c8eadf2776d347f4c2ede75adfbbc82064826af9a8ead";

/**
 * A2 (runtime `pi`): Rechenwerkzeuge im Arbeitscontainer, Python 3.13 mit Standardbibliothek (csv, statistics, decimal).
 * Ein Patch hinter dem neuesten (3.13.16) gewählt, Image vom 2026-09-17.
 */
export const PI_CALC_IMAGE =
  "python:3.13.15-alpine3.23@sha256:6438599575cca0d1df94aeee0d2ae088d4d8846eab554b2ee7784a3a6df0d516";

/**
 * A6 (runtime `pi_container`): Node-22-Laufzeit für das Starter-Repo. 22.23.3 statt 22.23.4 (seit 2026-10-20):
 * gleiche Version wie der Runner, Image vom 2026-09-23. Ohne Netz: Abhängigkeiten des Starter-Repos liefert die Suite mit.
 */
export const PI_NODE_IMAGE =
  "node:22.23.3-alpine3.23@sha256:baf676f7d0e552f3231945c2f979055ca121bce128c152f7a34e6bd1728b1c5a";
