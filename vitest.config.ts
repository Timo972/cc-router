import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Telemetry is off for the whole suite so tests neither read the
    // developer's ~/.cc-router/telemetry.json nor reach PostHog. Telemetry
    // tests opt back in by clearing the kill switch and pointing
    // TELEMETRY_PATH at their own fixture.
    env: {
      CC_ROUTER_TELEMETRY: "0",
      TELEMETRY_PATH: join(tmpdir(), "cc-router-vitest-telemetry.json"),
    },
    // A fresh, empty home directory for every test file (see the helper).
    setupFiles: ["./src/__tests__/helpers/isolated-home.ts"],
    typecheck: {
      tsconfig: "./tsconfig.test.json",
    },
    globals: true,
    environment: "node",
    include: ["src/__tests__/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: [
        "src/proxy/**/*.ts",
        "src/config/**/*.ts",
        "src/utils/**/*.ts",
      ],
      exclude: [
        "src/cli/**",
        "src/ui/**",
        "src/__tests__/**",
      ],
      // Measured at 75.7% lines, 77.9% functions, 74.3% branches and 74.9%
      // statements, rounded down so platform-specific paths do not flip CI.
      // Raise them as coverage grows; never lower them to make a change pass.
      thresholds: {
        lines: 74,
        functions: 76,
        branches: 73,
        statements: 73,
      },
    },
  },
});
