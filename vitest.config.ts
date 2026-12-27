import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "{apps/{server,web,worker,supervisor,agent-computer,model-gateway},packages/{contracts,client-core,core,adapter-kit,adapters,db,runner,testkit}}/src/**/*.test.ts",
      "apps/mobile/{lib,components}/**/*.test.ts",
      "packages/dev-tools/check-docs.test.mjs",
      "packages/dev-tools/*.test.ts",
    ],
    exclude: ["packages/testkit/src/**/*.live.test.ts"],
    environment: "node",
    setupFiles: ["./packages/testkit/src/pin-test-env.ts"],
    // No-op unless VERIFY_DATABASE=1: recreates and migrates the test database.
    globalSetup: ["./packages/testkit/src/postgres-global-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000
  }
});
