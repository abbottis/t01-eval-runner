import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Tests dürfen keine echten Provider erreichen; simulierte Antworten liegen in tests/fixtures.
    environment: "node",
  },
});
