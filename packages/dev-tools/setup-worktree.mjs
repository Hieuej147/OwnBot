import { execFileSync } from "node:child_process";
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync,
} from "node:fs";
import { join } from "node:path";

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function regularEnv(path, checkout) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`The ${checkout} .env must be a regular file and cannot be a symlink.`);
  return stat;
}

function setup() {
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
  const primary = git(root, ["worktree", "list", "--porcelain", "-z"]).split("\0\0", 1)[0].split("\0");
  if (primary.includes("bare")) return;
  if (!primary[0]?.startsWith("worktree ")) throw new Error("Could not locate the main Git checkout.");
  const main = primary[0].slice("worktree ".length);
  if (root === main) return;

  const source = join(main, ".env");
  const destination = join(root, ".env");
  if (regularEnv(destination, "worktree's")) {
    writeSync(1, "Keeping this worktree's existing .env.\n");
    return;
  }
  if (!regularEnv(source, "main checkout's")) return;
  for (const checkout of [main, root]) {
    try {
      git(checkout, ["check-ignore", "-q", "--", ".env"]);
    } catch {
      throw new Error("Both .env paths must be ignored by Git before copying.");
    }
  }

  const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("The main checkout's .env must be a regular file.");
    const temporary = mkdtempSync(join(root, ".env.setup-"));
    try {
      const copy = join(temporary, ".env");
      writeFileSync(copy, readFileSync(fd), { flag: "wx", mode: 0o600 });
      try {
        // Publish the completed file atomically without replacing an existing destination.
        linkSync(copy, destination);
      } catch (error) {
        if (error.code !== "EEXIST" || !regularEnv(destination, "worktree's")) throw error;
        writeSync(1, "Keeping this worktree's existing .env.\n");
        return;
      }
      writeSync(1, "Copied the main checkout's .env to this worktree.\n");
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  } finally {
    closeSync(fd);
  }
}

try {
  setup();
} catch (error) {
  writeSync(2, `${error.message}\n`);
  process.exitCode = 1;
}
