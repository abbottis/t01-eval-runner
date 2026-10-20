#!/usr/bin/env bash
# Prüft die Voraussetzungen für die Mac-Integrationstests (Container-Isolation, Pi).
# Installiert NICHTS. Gibt nur aus, was vorhanden ist und was fehlt.
# Exit-Code 0 = alles vorhanden, 1 = mindestens eine Voraussetzung fehlt.
set -u

fehlt=0
ok()   { printf '  [ok]     %s\n' "$1"; }
miss() { printf '  [fehlt]  %s\n' "$1"; fehlt=1; }

echo "t01-eval-runner: Voraussetzungen prüfen"

# Node 22, mindestens 22.13 (node:sqlite für das Kostenbuch)
if command -v node >/dev/null 2>&1; then
  v="$(node -p 'process.versions.node')"
  major="${v%%.*}"; rest="${v#*.}"; minor="${rest%%.*}"
  if [ "$major" -eq 22 ] && [ "$minor" -ge 13 ]; then
    ok "Node $v"
  else
    miss "Node 22 (>= 22.13) erforderlich, gefunden: $v"
  fi
else
  miss "Node 22 (>= 22.13) nicht gefunden"
fi

# git
if command -v git >/dev/null 2>&1; then
  ok "$(git --version)"
else
  miss "git nicht gefunden"
fi

# Container-Laufzeit: Docker Desktop, OrbStack oder Colima; entscheidend ist ein erreichbares `docker info`
if command -v docker >/dev/null 2>&1; then
  if server="$(docker info --format '{{.ServerVersion}} ({{.OperatingSystem}})' 2>/dev/null)"; then
    ok "Docker-Daemon erreichbar: $server"
  else
    miss "docker-CLI vorhanden, Daemon nicht erreichbar (Docker Desktop/OrbStack/Colima starten)"
  fi
else
  hinweis=""
  [ -d /Applications/Docker.app ] && hinweis=" (Docker.app installiert, CLI nicht im PATH?)"
  [ -d /Applications/OrbStack.app ] && hinweis=" (OrbStack.app installiert, CLI nicht im PATH?)"
  command -v colima >/dev/null 2>&1 && hinweis=" (colima vorhanden, docker-CLI fehlt)"
  miss "Container-Laufzeit: docker-CLI nicht gefunden$hinweis; benötigt wird Docker Desktop, OrbStack oder Colima"
fi

if [ "$fehlt" -eq 0 ]; then
  echo "Ergebnis: alle Voraussetzungen erfüllt."
else
  echo "Ergebnis: Voraussetzungen fehlen (siehe oben). Es wurde nichts installiert."
fi
exit "$fehlt"
