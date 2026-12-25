import { randomBytes } from "node:crypto";
import { fstatSync, lstatSync, openSync, closeSync, unlinkSync, constants } from "node:fs";

type Stat = { dev: number; ino: number };
export interface MountFs {
  fstat(fd: number): Stat;
  lstat(path: string): Stat;
}

const realFs: MountFs = { fstat: (fd) => fstatSync(fd), lstat: (path) => lstatSync(path) };

/**
 * Whether the workspace root (opened as `rootFd` from `workspace`) is the Team bot directory at `teamPath`.
 * runc shows both mounts of the volume with one device. gVisor gives every mount its own device number
 * and keeps the host inode, so a matching inode on another device is confirmed by a fresh file
 * created in the workspace appearing with the same inode at the Team path.
 */
export function isSameMountedDirectory(rootFd: number, workspace: string, teamPath: string, fs: MountFs = realFs): boolean {
  const root = fs.fstat(rootFd);
  const team = fs.lstat(teamPath);
  if (root.ino !== team.ino) return false;
  if (root.dev === team.dev) return true;
  const name = `.ownbot-mount-check-${randomBytes(16).toString("hex")}`;
  const probe = openSync(`${workspace}/${name}`, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const created = fs.fstat(probe);
    const seen = fs.lstat(`${teamPath}/${name}`);
    return seen.ino === created.ino;
  } catch {
    return false;
  } finally {
    closeSync(probe);
    unlinkSync(`${workspace}/${name}`);
  }
}
