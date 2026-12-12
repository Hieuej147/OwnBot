/**
 * The sign-in configuration every test process runs with (pin-test-env.ts): one identity provider
 * (Google, which fetches nothing until somebody signs in), a fixed secret, the Vite origin. Test
 * sessions are real better-auth sessions signed with this secret (harness.ts asUser); never a
 * production value.
 */
export const TEST_AUTH_SECRET = "ownbot-test-only-auth-secret-never-use-in-production";
export const TEST_ORIGIN = "http://localhost:5173";
export const TEST_ADMIN_EMAIL = "admin@ownbot.test";

export const TEST_AUTH_ENV: Readonly<Record<string, string>> = {
  GOOGLE_OAUTH_CLIENT_ID: "ownbot-test-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "ownbot-test-client-secret",
  BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
  BETTER_AUTH_URL: TEST_ORIGIN,
  INITIAL_ADMIN_EMAILS: TEST_ADMIN_EMAIL,
};

/** Every variable the sign-in configuration reads: cleared before TEST_AUTH_ENV is applied. */
export const AUTH_ENV_KEYS = [
  "OWNBOT_SINGLE_USER",
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
  "BETTER_AUTH_TELEMETRY",
  "BETTER_AUTH_TELEMETRY_ENDPOINT",
  "BETTER_AUTH_TELEMETRY_DEBUG",
  "AUTH_RATE_LIMIT_ENABLED",
  "TRUSTED_ORIGINS",
  "INITIAL_ADMIN_EMAILS",
  "SIGNIN_ALLOWED_EMAIL_DOMAINS",
  "GOOGLE_OAUTH_CLIENT_ID",
  "GOOGLE_OAUTH_CLIENT_SECRET",
  "MICROSOFT_OAUTH_CLIENT_ID",
  "MICROSOFT_OAUTH_CLIENT_SECRET",
  "MICROSOFT_OAUTH_TENANT_ID",
  "OKTA_OAUTH_CLIENT_ID",
  "OKTA_OAUTH_CLIENT_SECRET",
  "OKTA_OAUTH_ISSUER",
  "OIDC_ISSUER",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
  "OIDC_NAME",
];
