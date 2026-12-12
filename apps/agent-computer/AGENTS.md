# Agent computer rules

- Keep browser, terminal, and workspace operations inside the isolated runtime. The only internal workspace dependency is `@ownbot/contracts`.
- Verify the operation's authority and scope. Preserve generation, expiry, replay, and path checks. Keep bootstrap and screen keys out of logs and responses.
- Respect egress policy enforced outside the container. Keep host Docker credentials and unrelated mounts out of the runtime.

From the repo root, run `pnpm exec vitest run apps/agent-computer/src apps/server/src/architecture-boundary.test.ts`. For image changes, run `VERIFY_COMPUTER_IMAGE=1 pnpm exec vitest run packages/testkit/src/computer-image.docker.test.ts` with Docker and `SANDBOX_TEST_IMAGE` set to the built computer image ID. Desktop helpers also have [Python tests](desktop/test_focus_or_launch.py).
