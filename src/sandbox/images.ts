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
