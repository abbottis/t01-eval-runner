import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // *.mac.test.ts brauchen eine Container-Laufzeit (Docker/OrbStack/Colima) und laufen nur über `npm run test:mac`
    // (vitest.mac.config.ts), nicht in der GitHub-CI.
    exclude: ["**/node_modules/**", "tests/**/*.mac.test.ts"],
    // Tests dürfen keine echten Provider erreichen; simulierte Antworten liegen in tests/fixtures.
    environment: "node",
  },
});
