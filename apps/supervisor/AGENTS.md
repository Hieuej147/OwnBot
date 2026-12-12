# Supervisor rules

- Keep Docker orchestration and host credentials on the supervisor. The only internal workspace dependency is `@ownbot/contracts`.
- Check owner, bot, and generation before changing a computer. Validate screen capabilities against their current target and expiry. Preserve control leases and invalidate stale sessions after a restart or replacement.
- Preserve host-side egress controls and the separate private and Web access modes. Keep LAN, private addresses, the Docker host, and cloud metadata unreachable. Keep tokens and capability URLs out of logs.

From the repo root, run `pnpm exec vitest run apps/supervisor/src apps/server/src/architecture-boundary.test.ts`. For changes to egress or screens, also use the Docker checks in [sandbox-egress.docker.test.ts](../../packages/testkit/src/sandbox-egress.docker.test.ts) and [sandbox-screen.docker.test.ts](../../packages/testkit/src/sandbox-screen.docker.test.ts) with their documented flags and image prerequisites.
