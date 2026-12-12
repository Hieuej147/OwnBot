# Releasing

The [Publish production images workflow](../.github/workflows/publish-image.yml) builds and verifies releases from Git tags that start with `v`.

## Choose the release commit

Use a commit already on `main`. Wait until the latest [CI](../.github/workflows/ci.yml) push run for that exact commit finishes successfully. The publish workflow checks that the tag resolves to a commit reachable from `main` and checks the push run against its SHA.

Push a version tag only when authorized to publish. The workflow builds from the resolved commit. GitHub Actions uses package write permission to publish to GHCR under the repository’s namespace.

## Check code provenance

Before tagging, run `pnpm check:overlap -- <checkout>` against a local checkout of each project whose license does not allow OwnBot to take its code. The report lists files that share at least 40 code tokens in a row with that project, longest first. Read each listed run: generic idioms such as schema builders may match by chance, but copied logic must be rewritten before the release. Code adapted from permissively licensed projects is listed in [THIRD_PARTY_NOTICES](../THIRD_PARTY_NOTICES) instead.

## Prove the production stack

CI tests the code but does not start the production Compose stack. Before tagging, run the staging proof on a Docker host where the production ports are free:

```bash
python3 infra/compose/production-smoke.py --project ownbot-staging --env-file <staging.env> <hostname>
```

Use an environment file with its own random secrets and the digests of the images you built. The script starts a new project with an empty database and applies every migration as the production database role. It checks readiness, HTTPS, the event stream, and the WebSocket route through Caddy. It then stops Postgres to confirm that the API health check fails and recovers. The project and its volumes are removed at the end.

## Check the publish run

| Image suffix | What the image runs |
| --- | --- |
| `-app` | API, worker, or migration service, depending on the command. |
| `-edge` | Caddy and the built web client. |
| `-supervisor` | Host-side Docker orchestration. |
| `-agent-computer` | Per-computer runtime. |
| `-egress-proxy` | Network policy proxy for restricted computers. |

The workflow publishes each image with the version tag and a `sha-<commit>` tag. BuildKit also generates provenance and an SBOM. The verification step requests an anonymous pull token and checks the digest and both tags. GHCR creates a new package as private, so expect this step to fail on the first release. Make the five packages public in their GitHub package settings, then rerun the failed jobs. If it fails on a later release, check the visibility of the package in GHCR and whether both tags resolve to the produced digest.

## Save the release manifest

After all image jobs pass, the workflow attaches `release-manifest.txt` to the public GitHub Release for the tag. It also uploads the `release-manifest-<tag>-<attempt>` Actions artifact. The manifest records the version, commit, image prefix, and five digests. Keep the complete file with deployment and recovery material. Follow [Self-hosting](self-hosting.md#pin-a-release) to deploy the full digest set.

Cloud-init downloads the asset for the selected tag. The updater discovers published stable `vMAJOR.MINOR.PATCH` releases that carry the asset. Older releases may only have the Actions artifact. Once a public release manifest exists, publish changes under a new version tag.

Use [Development](development.md#build-production-images) to build the same targets locally for review.
