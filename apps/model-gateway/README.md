# Model gateway

The model gateway serves Team API keys for OpenCode Go, Pi, Inception, DeepSeek, OpenRouter, Claude Code and Codex. Claude, Codex, Kimi and Mistral Vibe support owner-account grants using a saved API key or provider sign-in.

The worker uses a run-scoped capability for each HTTP exchange. Postgres admission checks the actor, bot access, provider grant or Team setting, run lease, optional quota and computer session. The worker carries inference on the existing agent stdio connection. The CLI contacts a loopback endpoint with placeholder authentication. The gateway grants requests only to fixed HTTPS hosts, methods and paths and refuses redirects.

The gateway mounts the owner’s provider homes. The five Team-only homes and the Vibe home are read-only. Claude, Codex and Kimi OAuth refresh uses a Postgres advisory lease per provider. The gateway writes the rotated credential atomically and syncs the directory before releasing the lease. If an OAuth provider rotates a token and the gateway crashes before the replacement is durable, the owner may need to reconnect. The gateway exposes a permission-restricted Unix socket to host services and publishes no network ports. Request and response bodies and credentials stay out of logs.

## Enable in production

Use the updated app, supervisor, and computer images with the production Compose file and the computers overlay. Set `MODEL_GATEWAY_ENABLED=true`, supply the same `MODEL_GATEWAY_KEY` of at least 32 random bytes to the gateway, API, and worker, and start Compose with `--profile model-gateway`. Keep the default socket path `/run/ownbot-model/gateway.sock` in Compose. Local setups may override it with `MODEL_GATEWAY_SOCKET`. Install the supported provider pins through Settings and complete the owner sign-in or save the owner's API key there. The owner's interactive runs prefer a saved API key when both credentials are available.

Before upgrading, stop and remove computers from the old member Team-key path and rotate the keys those computers could read. Start the updated images together. In development, restart the gateway when installing a provider whose home volume did not exist when the gateway started.

For Team keys, enable the provider under **People → Team keys for members** after saving the key. Under a person’s **Access and sessions**, set optional daily or concurrent limits per provider. The daily limit resets at midnight UTC. Shared model lists come from the gateway catalog. The Inception catalog lists the chat models available to the pinned Pi adapter. Inception serves the Mercury API through December 28, 2026. See the [Inception wind-down notice](https://docs.inceptionlabs.ai/support/wind-down). Turning off a Team provider stops the members’ running Team-key runs and refuses later requests. Quota-limited shared access requires a durable run reservation, so helper probes are refused for that access.

For owner-account grants, choose the provider and credential under the person’s **Access and sessions** and acknowledge that provider’s terms. Revoking a grant stops pending runs, cancels active streams and denies subsequent provider calls. Claude uses the configured model or CLI default. Codex uses HTTPS Responses and falls back to HTTPS when an upgrade is refused by the computer relay.

| Provider pin | Host credential and routes |
| --- | --- |
| Kimi 1.52.0 | The sign-in file is `.kimi/credentials/kimi-code.json`. Refresh uses `POST https://auth.kimi.com/api/oauth/token`. Inference uses `POST https://api.kimi.com/coding/v1/chat/completions` for both the sign-in and a saved Kimi Code API key. The member's `KIMI_BASE_URL` overrides `providers.*.base_url` with the loopback relay. ACP reads a local placeholder file to start the session. [Pinned ACP source](https://github.com/MoonshotAI/kimi-cli/blob/1.52.0/src/kimi_cli/acp/server.py) · [Legacy config reference](https://moonshotai.github.io/kimi-cli/en/configuration/env-vars.html) |
| Mistral Vibe 3.1.0 | Browser sign-in uses the API-key flow and saves a long-lived key in `.vibe/.env` on headless Linux. The gateway sends `POST https://api.mistral.ai/v1/chat/completions` using that key or a separately saved key. Vibe receives a placeholder key and a loopback `api_base` with `preserve_api_base` enabled. Vibe introduced `credential_command` in 3.2.0. [Vibe 3.1.0 ACP behavior](https://github.com/nightly-labs/openbot/issues/5712) · [Vibe 3.0.4 release notes](https://newreleases.io/project/github/mistralai/mistral-vibe/release/v3.0.4) · [Vibe 3.2.0 release notes](https://newreleases.io/project/pypi/mistral-vibe/release/3.2.0) |

Neither owner chat route accepts query parameters. The model picker lists the single coding model configured for each relay.

Hermes 0.23.2 remains on personal sign-in. The Nous OAuth inference credential is minted separately, and the pin's ability to use the loopback override throughout ACP boot with a placeholder remains unverified. The later override change documents gaps in the pool and explicit-provider paths. [Hermes override change](https://git.cosmolan.fr/mirrors/hermes-agent/src/commit/01bf61c865c31d47be6cd4cfcc3ecef1a28aba0b)

OpenCode 2.4.4 Console sharing requires verified headless account discovery and renewal for SQLite-backed Console sessions. The existing OpenCode Go Team key route serves Go models. [OpenCode 2.4.4 Console source](https://fossies.org/diffs/opencode/2.4.3_vs_2.4.4/packages/core/src/console-access.ts-diff.html) · [CLI credential documentation](https://opencode.ai/docs/cli/providers/)

Grok 1.0.22 remains on personal sign-in. The public override documentation covers newer Grok Build versions, and the pinned personal chat proxy, settings and catalog paths remain unverified with a placeholder. [Grok configuration](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/05-configuration.md) · [Custom model endpoints](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-shell/README.md)

## Verification

Unit coverage uses fake upstreams. Postgres coverage uses the guarded test database. The Docker isolation check requires local computer and proxy images and runs only with `VERIFY_SANDBOX=1`, `SANDBOX_TEST_RUNTIME=runc` or `runsc`, `SANDBOX_TEST_IMAGE`, and `SANDBOX_PROXY_TEST_IMAGE`. Set `SANDBOX_TEST_CLAUDE_RUNTIME_VOLUME` to the installed Claude Code 2.1.263 runtime or `SANDBOX_TEST_KIMI_RUNTIME_VOLUME` to the installed Kimi 1.52.0 runtime. The test copies each specified runtime into a throwaway volume and uses fake upstreams. The Team-key and Kimi checks scan the live computer environment, provider home and process arguments for fixture credentials.
