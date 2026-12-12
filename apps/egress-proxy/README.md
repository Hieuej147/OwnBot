# OwnBot egress proxy

The supervisor runs this proxy separately from a computer with Web access off. The proxy enforces a destination allowlist and filters resolved addresses. The computer uses an internal Docker bridge to reach the proxy. See [Computers](../../docs/computers.md#set-web-access).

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
