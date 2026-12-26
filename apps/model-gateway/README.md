# Model gateway

The model gateway serves Team API keys for OpenCode Go, Pi, Inception, DeepSeek, OpenRouter, Claude Code and Codex. It also serves Claude and Codex owner-account grants using a saved API key or provider sign-in.

The worker uses a run-scoped capability for each HTTP exchange. Postgres admission checks the actor, bot access, provider grant or Team setting, run lease, optional quota and computer session. The worker carries inference on the existing agent stdio connection. The CLI contacts a loopback endpoint with placeholder authentication. The gateway grants requests only to fixed HTTPS hosts, methods and paths and refuses redirects.

The gateway mounts the owner’s provider homes. The five Team-only gateway mounts are read-only. Claude and Codex OAuth refresh uses a Postgres advisory lease per provider and writes to the corresponding owner home. The gateway exposes a permission-restricted Unix socket to host services and publishes no network ports. Request and response bodies and credentials stay out of logs.

## Enable in production

Use the updated app, supervisor, and computer images with the production Compose file and the computers overlay. Set `MODEL_GATEWAY_ENABLED=true`, supply the same `MODEL_GATEWAY_KEY` of at least 32 random bytes to the gateway, API, and worker, and start Compose with `--profile model-gateway`. Keep the default socket path `/run/ownbot-model/gateway.sock` in Compose. Local setups may override it with `MODEL_GATEWAY_SOCKET`. Install the supported provider pins through Settings and complete the owner sign-in or save the owner's API key there. The owner's interactive runs prefer a saved API key when both credentials are available.

Before upgrading, stop and remove computers from the old member Team-key path and rotate the keys those computers could read. Start the updated images together. In development, restart the gateway when installing a provider whose home volume did not exist when the gateway started.

For Team keys, enable the provider under **People → Team keys for members** after saving the key. Under a person’s **Access and sessions**, set optional daily or concurrent limits per provider. The daily limit resets at midnight UTC. Shared model lists come from the gateway catalog. The Inception catalog lists the chat models available to the pinned Pi adapter. Inception serves the Mercury API through December 28, 2026. See the [Inception wind-down notice](https://docs.inceptionlabs.ai/support/wind-down). Turning off a Team provider stops the members’ running Team-key runs and refuses later requests. Quota-limited shared access requires a durable run reservation, so helper probes are refused for that access.

For Claude or Codex owner-account grants, choose the provider and credential under the person’s **Access and sessions**. Revoking an owner-account grant stops pending runs and denies subsequent provider calls. Claude owner-account grants use the configured model or CLI default. Codex uses HTTPS Responses and falls back to HTTPS when an upgrade is refused by the computer relay.

## Verification

Unit coverage uses fake upstreams. Postgres coverage uses the guarded test database. The Docker isolation check requires local computer and proxy images and runs only with `VERIFY_SANDBOX=1`, `SANDBOX_TEST_RUNTIME=runc` or `runsc`, `SANDBOX_TEST_IMAGE`, `SANDBOX_PROXY_TEST_IMAGE`, and `SANDBOX_TEST_CLAUDE_RUNTIME_VOLUME` pointing to a local volume containing the installed Claude Code 2.1.263 launcher. The test copies the runtime into a throwaway volume, exercises the owner sign-in and Team-key modes with fake upstreams, and checks the live computer environment, provider home and process arguments for the fixture Team key.
