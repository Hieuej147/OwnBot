import { createRequire } from "node:module";

/** Linux O_PATH, a metadata-only descriptor flag that Node's fs.constants omits. */
export const O_PATH = 0o10000000;

/**
 * The native guard (guard/ownbot_guard.c), the only way this API opens a workspace path. Loaded
 * from a root-owned path baked into the image; never from the workspace, never optional: without
 * it the computer does not start.
 */
export interface Guard {
  disableDump(): void;
  isDumpable(): number;
  /** openat2(dirfd, path, flags, mode) beneath dirfd, no symlinks, no magic links, no other mount. */
  openBeneath(dirfd: number, path: string, flags: number, mode: number): number;
  probe(): boolean;
}

/** The default place of the built module in the image (read-only rootfs, root-owned). */
export const GUARD_MODULE_PATH = "/opt/ownbot/guard/ownbot_guard.node";

/** Loads the guard module, or throws: there is no fallback. */
export function loadGuard(path: string = GUARD_MODULE_PATH): Guard {
  const loaded = createRequire(import.meta.url)(path) as Partial<Guard>;
  for (const name of ["disableDump", "isDumpable", "openBeneath", "probe"] as const) {
    if (typeof loaded[name] !== "function") throw new Error(`guard module lacks ${name}`);
  }
  return loaded as Guard;
}

/**
 * Hardens this process before it holds a secret: not dumpable (so /proc/<pid>/{environ,mem,fd}
 * and ptrace are closed to a shell of the same UID), checked, and openat2 available. Throws on any
 * failure; the caller exits.
 */
export function hardenProcess(guard: Guard): void {
  guard.disableDump();
  if (guard.isDumpable() !== 0) throw new Error("the process is still dumpable");
  if (!guard.probe()) throw new Error("openat2 is unavailable");
}
