# Model gateway

The gateway gives isolated Claude Code 2.1.263 and Codex 0.160.1 sessions access to an owner's saved API key or provider sign-in. The worker obtains a short-lived capability for each HTTP exchange. The capability binds the provider, credential revision, actor, bot, deployment, run lease, and computer generation and fence. The gateway verifies the live run and grant in Postgres. The worker carries inference over the existing agent stdio connection, and the CLI contacts a loopback relay in its own computer with dummy authentication. The computer keeps its normal Web access setting; the CLI holds only placeholder credentials, so it needs no provider host.

The gateway reads the owner's existing provider volumes. It handles OAuth refresh under a Postgres advisory lease per provider. The service accepts HTTP on a permission-restricted Unix socket mounted in the host services. It publishes no network ports and uses the private Compose bridge to connect to Postgres and reach the fixed provider HTTPS endpoints. Requests and response bodies are excluded from logs.

## Enable in production

Use the updated app, supervisor, and computer images with the production Compose file and the computers overlay. Set `MODEL_GATEWAY_ENABLED=true`, supply the same `MODEL_GATEWAY_KEY` of at least 32 random bytes to the gateway, API, and worker, and start Compose with `--profile model-gateway`. Keep the default socket path `/run/ownbot-model/gateway.sock` in Compose. Local setups may override it with `MODEL_GATEWAY_SOCKET`. Install the supported provider pins through Settings and complete the owner sign-in or save the owner's API key there. The owner's interactive runs prefer a saved API key when both credentials are available.

In **People**, open a person's **Access and sessions**, choose a provider and credential, and acknowledge the provider's terms. Grant only the provider access this person needs. Bot access is managed separately. The enabled gateway accepts only the supported Claude and Codex pins for owner-shared access. Drain existing shared CLI sessions before enabling it. Daily run and concurrent run limits are optional. The daily limit resets at midnight UTC. The member can see the grant, usage, and reset time under **Settings → Providers**. Revoking the grant stops pending runs and denies subsequent provider calls.

Claude uses the configured model or CLI default. Codex model discovery runs through the gateway. Codex uses HTTPS Responses and falls back to HTTPS when an upgrade is refused by the computer relay. The live Claude OAuth and Codex workspace routing flows still need a real-account pass-through check before enabling subscription grants. Owner-only helper calls use a probe capability tied to their live computer session.

## Verification

Unit coverage uses fake upstreams. Postgres coverage uses the guarded test database. The Docker isolation check requires local computer and proxy images and runs only with `VERIFY_SANDBOX=1`, `SANDBOX_TEST_RUNTIME=runc` or `runsc`, `SANDBOX_TEST_IMAGE`, `SANDBOX_PROXY_TEST_IMAGE`, and `SANDBOX_TEST_CLAUDE_RUNTIME_VOLUME` pointing to a local volume containing the installed Claude Code 2.1.263 launcher. The test copies the runtime into a throwaway volume and uses a fake upstream.
