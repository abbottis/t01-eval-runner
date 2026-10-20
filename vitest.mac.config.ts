import { defineConfig } from "vitest/config";

// Integrationstests mit echter Container-Laufzeit (Etappe A.3, MacBook). Start: `npm run test:mac`.
// Voraussetzungen prüft scripts/check-mac.sh. Weiterhin nur simulierte Providerantworten, keine Kosten.
export default defineConfig({
  test: {
    include: ["tests/**/*.mac.test.ts"],
    environment: "node",
    // Containerstart und docker exec brauchen Sekunden, nicht Millisekunden
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Nacheinander: begrenzt die Last auf die Container-Laufzeit und hält Fehlerbilder eindeutig
    fileParallelism: false,
  },
});
