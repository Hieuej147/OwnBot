# OwnBot egress proxy

Computers on an internal Docker bridge use the egress proxy. It enforces the configured allowlist or permits public Web access for a granted member’s private bot. It filters resolved addresses in both modes. Member visit records contain only the destination host and time and are rate limited at the proxy. Deploy the supervisor and proxy image from the same release. See [Computers](../../docs/computers.md#set-web-access).

| Entry point | Responsibility |
| --- | --- |
| [build-image.sh](build-image.sh) | Stages checksum-verified upstream inputs and builds the image. |
| [Dockerfile](Dockerfile) | Builds the Go wrapper and Smokescreen into the proxy image. |
| [wrapper](wrapper) | Policy, resolver, logging, and proxy startup. |

## Build and configure

Run the build script from the checkout root.

```bash
bash apps/egress-proxy/build-image.sh
```

Set `SUPERVISOR_PROXY_IMAGE` to the emitted local image ID. In production, pull the pinned egress proxy image from the release manifest. The supervisor supplies proxy policy to the container. Set the host ceiling and optional DNS resolvers in [Configuration](../../docs/configuration.md#enable-bot-computers).

## Test

Use the wrapper tests in [wrapper_test.go](wrapper/wrapper_test.go) and the [Docker egress suite](../../packages/testkit/src/sandbox-egress.docker.test.ts). The integration suite requires the built computer and proxy images and the opt-in flags listed in [Development](../../docs/development.md#docker-tests).
