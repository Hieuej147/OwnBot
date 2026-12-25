import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { isSameMountedDirectory, type MountFs } from "./team-mount.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "team-mount-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const fd = openSync(workspace, constants.O_RDONLY | constants.O_DIRECTORY);
  return { root, workspace, fd, close: () => closeSync(fd) };
}

// gVisor reports each mount of one volume with its own device number and the host inode.
const ownDevicePerMount = (teamPrefix: string): MountFs => ({
  fstat: (fd) => fstatSync(fd),
  lstat: (path) => {
    const { dev, ino } = lstatSync(path);
    return { dev: path.startsWith(teamPrefix) ? dev + 1 : dev, ino };
  },
});

test("one device and inode is the same directory, as under runc", () => {
  const { workspace, fd, close } = fixture();
  try {
    expect(isSameMountedDirectory(fd, workspace, `${workspace}/.`)).toBe(true);
    expect(readdirSync(workspace)).toEqual([]);
  } finally {
    close();
  }
});

test("another device with the same inode is confirmed by a probe file, as under gVisor", () => {
  const { workspace, fd, close } = fixture();
  try {
    // The Team path is the same directory reached through another mount.
    expect(isSameMountedDirectory(fd, workspace, `${workspace}/.`, ownDevicePerMount(`${workspace}/.`))).toBe(true);
    expect(readdirSync(workspace)).toEqual([]);
  } finally {
    close();
  }
});

test("a different directory is refused, whatever the devices say", () => {
  const { root, workspace, fd, close } = fixture();
  const other = join(root, "other");
  mkdirSync(other);
  try {
    expect(isSameMountedDirectory(fd, workspace, other)).toBe(false);
    expect(isSameMountedDirectory(fd, workspace, other, ownDevicePerMount(other))).toBe(false);
  } finally {
    close();
  }
});

test("a matching inode on another device without the probe file is refused and leaves no file", () => {
  const { root, workspace, fd, close } = fixture();
  const other = join(root, "other");
  mkdirSync(other);
  const lying: MountFs = {
    fstat: (descriptor) => fstatSync(descriptor),
    lstat: (path) => path === other ? { dev: -1, ino: fstatSync(fd).ino } : lstatSync(path),
  };
  try {
    expect(isSameMountedDirectory(fd, workspace, other, lying)).toBe(false);
    expect(readdirSync(workspace)).toEqual([]);
  } finally {
    close();
  }
});
