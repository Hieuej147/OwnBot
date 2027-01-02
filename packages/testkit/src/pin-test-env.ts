import { AUTH_ENV_KEYS, TEST_AUTH_ENV } from "./test-auth-env.ts";
import { testDatabaseUrl } from "./test-database.ts";

const SECRET_ENV_KEYS = [
  "COMPUTER_TOKEN",
  "OPENAI_API_KEY",
  "SEMANTIC_MEMORY_EMBEDDINGS_URL",
  "SEMANTIC_MEMORY_EMBEDDINGS_API_KEY",
  "SEMANTIC_MEMORY_EMBEDDINGS_MODEL",
  "SEMANTIC_MEMORY_EMBEDDINGS_DIMENSION",
  "ANTHROPIC_API_KEY",
  "AZURE_OPENAI_KEY",
  "GOOGLE_API_KEY",
  "COHERE_API_KEY",
  "HF_TOKEN",
  "OWNBOT_SECRETS_KEY",
  "MCP_CREDENTIALS",
  "COMPOSIO_API_KEY",
  "COMPOSIO_BASE_URL",
  "COMPOSIO_TOOLKITS",
  "COMPOSIO_PUBLIC_ORIGIN",
  "COMPOSIO_CONNECT_MODE",
  "TELEMETRY_ENDPOINT",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
];

for (const key of SECRET_ENV_KEYS) {
  delete process.env[key];
}

process.env.NODE_ENV ??= "test";
process.env.LOG_LEVEL = "off";
process.env.TZ = "UTC";
// No background title call after each run: tests count provider requests and usage rows. The
// title tests turn it on explicitly (createThreadTitler({ enabled: true })).
process.env.THREAD_TITLES = "off";
process.env.MESSAGING_ENABLED = "0";
// Historical approval/deny regressions exercise rules explicitly. Always-allow tests opt in.
process.env.TOOL_POLICY_MODE = "rules";
// Sign-in: the test configuration only, whatever the shell exported (test-auth-env.ts).
for (const key of AUTH_ENV_KEYS) delete process.env[key];
Object.assign(process.env, TEST_AUTH_ENV);

// Realtime listeners must stay on the guarded test database as well.
delete process.env.REALTIME_DATABASE_URL;
delete process.env.DB_POOL_CHECKOUT_TIMEOUT_MS;

if (process.env.VERIFY_DATABASE !== "1") {
  delete process.env.DB_POOL_MAX;
  delete process.env.DATABASE_URL;
} else {
  // Database tests only ever see the test database (created and migrated by
  // postgres-global-setup.ts). An exported DATABASE_URL, e.g. the dev database, is replaced,
  // and testDatabaseUrl() throws when TEST_DATABASE_URL names any other database.
  process.env.DATABASE_URL = testDatabaseUrl();
}
