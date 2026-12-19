import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const production = fileURLToPath(new URL("../production/", import.meta.url));
let work: string;
let backup: string;
let calls: string;
let fixtureScripts: string;

beforeEach(() => {
  work = mkdtempSync(join(production, ".script-test-"));
  backup = join(work, "backup");
  calls = join(work, "calls");
  fixtureScripts = join(work, "apps", "server", "production");
  mkdirSync(fixtureScripts, { recursive: true });
  mkdirSync(join(work, "infra", "compose"), { recursive: true });
  for (const name of ["backup.sh", "backup-policy.sh"]) copyFileSync(join(production, name), join(fixtureScripts, name));
  mkdirSync(join(work, "volume"));
  writeFileSync(join(work, "volume", "sample"), "sample bytes");
  writeFileSync(join(work, "docker"), `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$TEST_CALLS"
case "$1 $2" in
  'container ls')
    case "$*" in
      *label=com.docker.compose.project=*)
        if [[ -f "$TEST_STOPPED" ]]; then printf 'postgres\\n'; else printf '%s\\n' "$TEST_SERVICES"; fi ;;
      *label=ownbot.deployment=*) printf '%s' "$TEST_COMPUTERS" ;;
    esac ;;
  'container inspect') printf 'sha256:example\\n' ;;
  'compose --project-name')
    case "$*" in
      *'/host-drain.ts begin '*|*'/host-drain.ts end '*) ;;
      *' stop '*) touch "$TEST_STOPPED" ;;
      *' start --wait '*) rm -- "$TEST_STOPPED" ;;
      *'ps -q postgres') printf 'database-container\\n' ;;
      *'pg_dump '*) printf 'mock database' ;;
      *'pg_restore --list') test "$(cat)" = 'mock database' ;;
      *) exit 101 ;;
    esac ;;
  'volume ls')
    case "$*" in
      *ownbot.deployment*) printf 'ownbot-production-w-123\\n' ;;
      *) printf '%s\\n' ownbot-production_postgres ownbot-production_artifacts ;;
    esac ;;
  'volume inspect') printf 'example.label=value\\n' ;;
  'run --rm')
    if [[ "$TEST_FAIL_ARCHIVE" == 1 ]]; then exit 65; fi
    tar -C "$TEST_VOLUME" -czf - . ;;
  *) exit 102 ;;
esac
`, { mode: 0o700 });
});

afterEach(() => rmSync(work, { recursive: true, force: true }));

function runBackup(overrides: Record<string, string> = {}, options: string[] = []) {
  return spawnSync("bash", [join(fixtureScripts, "backup.sh"), ...options, backup], {
    encoding: "utf8",
    env: {
      PATH: `${work}:${process.env.PATH}`,
      TEST_CALLS: calls,
      TEST_VOLUME: join(work, "volume"),
      TEST_STOPPED: join(work, "stopped"),
      TEST_SERVICES: "postgres",
      TEST_COMPUTERS: "",
      TEST_FAIL_ARCHIVE: "0",
      ...overrides,
    },
  });
}

test("quiesced base-only backups stop and restart services without loading the computer overlay", () => {
  const result = runBackup({ TEST_SERVICES: "postgres\ncaddy\napi\nworker" }, ["--quiesce"]);
  expect(result.status, result.stderr).toBe(0);
  const dockerCalls = readFileSync(calls, "utf8");
  const step = (text: string) => dockerCalls.indexOf(text);
  expect(step("host-drain.ts begin")).toBeGreaterThan(-1);
  expect(step(" stop caddy api worker")).toBeGreaterThan(step("host-drain.ts begin"));
  expect(step("host-drain.ts end")).toBeGreaterThan(step(" start --wait"));
  expect(dockerCalls).toContain(" stop caddy api worker");
  expect(dockerCalls).toContain(" start --wait --wait-timeout 240 caddy api worker");
  expect(dockerCalls).not.toContain("docker-compose.computers.yml");
});

test("backup publishes a checked dump and labeled volume archives, excluding raw Postgres data", () => {
  const result = runBackup();
  expect(result.status, result.stderr).toBe(0);
  const published = readdirSync(backup).find((name) => name.startsWith("ownbot-"));
  expect(published).toBeDefined();
  const directory = join(backup, published!);
  expect(readdirSync(directory)).toContain(".complete");
  expect(readdirSync(join(directory, "volumes")).sort()).toEqual([
    "ownbot-production-w-123.labels", "ownbot-production-w-123.tgz",
    "ownbot-production_artifacts.labels", "ownbot-production_artifacts.tgz",
  ]);
  expect(readFileSync(join(directory, "postgres.dump"), "utf8")).toBe("mock database");
  expect(spawnSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: directory }).status).toBe(0);
});

test.each([
  { TEST_SERVICES: "postgres\nworker", TEST_COMPUTERS: "" },
  { TEST_SERVICES: "postgres", TEST_COMPUTERS: "ownbot-production-c-123" },
])("backup refuses to dump with active writers (%j)", (overrides) => {
  const result = runBackup(overrides);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("before backup");
  expect(readFileSync(calls, "utf8")).not.toContain("pg_dump");
});

test("a failed volume archive leaves no published backup", () => {
  expect(runBackup({ TEST_FAIL_ARCHIVE: "1" }).status).toBe(65);
  expect(readdirSync(backup)).toEqual([".backup.lock"]);
});

test.each(["-1", "07", "x", "10000"])("backup rejects invalid retention count %s", (count) => {
  expect(runBackup({ OWNBOT_BACKUP_KEEP_DAILY: count }).status).toBe(2);
  expect(readdirSync(work)).not.toContain("calls");
});

test("backup rejects an offsite destination without encryption and refuses an unmounted disk", () => {
  expect(runBackup({ OWNBOT_BACKUP_REMOTE: "offsite:ownbot/backups" }).stderr).toContain("requires age recipients");
  expect(runBackup({ OWNBOT_BACKUP_MOUNT: work }).stderr).toContain("configured mounted disk");
  expect(readdirSync(work)).not.toContain("calls");
});

test("retention keeps seven distinct UTC days and four earlier ISO weeks", () => {
  const snapshots = [
    "20261205T010000", "20261205T030000", "20261204T000000", "20261203T000000", "20261202T000000",
    "20261201T000000", "20261130T000000", "20261129T000000", "20261128T000000", "20261123T000000",
    "20261122T000000", "20261120T000000", "20261115T000000", "20261108T000000", "20261101T000000", "20261025T000000",
  ].map((stamp) => `ownbot-${stamp}Z-abcdefgh`);
  const list = join(work, "snapshots.txt");
  writeFileSync(list, [...snapshots, "other-backup", "ownbot-20260231T000000Z-abcdefgh", "ownbot-20260402T001000Z-../oops"].join("\n"));
  const result = spawnSync("bash", ["-c", 'source "$1"; read_backup_settings; expired_snapshots "$daily" "$weekly" "$2" < "$3"',
    "backup-policy", join(fixtureScripts, "backup-policy.sh"), snapshots[1]!, list], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim().split("\n")).toEqual([0, 8, 9, 11, 15].map((index) => snapshots[index]));
});

test("scheduled backup resumes its services if archive capture fails", () => {
  const result = runBackup({ TEST_SERVICES: "postgres\ncaddy\napi\nworker\nsupervisor", TEST_FAIL_ARCHIVE: "1" }, ["--quiesce"]);
  expect(result.status).toBe(65);
  const commands = readFileSync(calls, "utf8");
  expect(commands).toContain(" stop caddy api worker supervisor");
  expect(commands).toContain(" start --wait --wait-timeout 240 caddy api worker supervisor");
  expect(readdirSync(backup)).toEqual([".backup.lock"]);
});

test("local retention prunes completed OwnBot snapshots and leaves incomplete or unrelated entries", () => {
  const stale = join(backup, "ownbot-20200101T000000Z-abcdefgh");
  const incomplete = join(backup, "ownbot-20200102T000000Z-abcdefgh");
  const unrelated = join(backup, "separate-manual-backup");
  for (const path of [stale, incomplete, unrelated]) mkdirSync(path, { recursive: true });
  for (const path of [stale, unrelated]) writeFileSync(join(path, "SHA256SUMS"), "fixture digest");
  const result = runBackup({ OWNBOT_BACKUP_KEEP_DAILY: "1", OWNBOT_BACKUP_KEEP_WEEKLY: "0" });
  expect(result.status, result.stderr).toBe(0);
  expect(readdirSync(backup)).not.toContain("ownbot-20200101T000000Z-abcdefgh");
  expect(readdirSync(backup)).toEqual(expect.arrayContaining(["ownbot-20200102T000000Z-abcdefgh", "separate-manual-backup"]));
});

test.each([false, true])("offsite backup uploads only ciphertext and marks it complete after checking (failure: %s)", (fails) => {
  const recipients = join(work, "recipients.txt");
  const config = join(work, "rclone.conf");
  writeFileSync(recipients, "mock public recipient\n");
  writeFileSync(config, "synthetic private value\n");
  writeFileSync(join(work, "age"), `#!/bin/bash
if [[ "$4" == --output ]]; then
  cat >/dev/null
  printf 'mock ciphertext' > "$5"
else
  cat >/dev/null
fi
`, { mode: 0o700 });
  writeFileSync(join(work, "rclone"), `#!/bin/bash
printf 'rclone %s\\n' "$*" >> "$TEST_CALLS"
if [[ "$3" == check && "$TEST_OFFSITE_FAIL" == yes ]]; then
  printf 'synthetic private value\\n' >&2
  exit 1
fi
if [[ "$3" == lsf ]]; then
  marker=$(awk '/rclone .*copyto .*SHA256SUMS/ { print $NF }' "$TEST_CALLS" | cut -d/ -f3-)
  printf '%s\\n' "$marker" 'ownbot-20200101T000000Z-abcdefgh/SHA256SUMS' 'ownbot-20200102T000000Z-abcdefgh/snapshot.tar.age' 'unrelated/SHA256SUMS'
  exit 0
fi
`, { mode: 0o700 });
  const result = runBackup({
    TEST_SERVICES: "postgres\ncaddy\napi\nworker\nsupervisor",
    OWNBOT_BACKUP_REMOTE: "offsite:ownbot/backups", OWNBOT_BACKUP_AGE_RECIPIENTS_FILE: recipients,
    OWNBOT_BACKUP_RCLONE_CONFIG: config, TEST_OFFSITE_FAIL: fails ? "yes" : "no",
    OWNBOT_BACKUP_KEEP_DAILY: "1", OWNBOT_BACKUP_KEEP_WEEKLY: "0",
  }, ["--quiesce"]);
  expect(result.status, result.stderr).toBe(fails ? 1 : 0);
  expect(result.stderr).not.toContain("synthetic private value");
  const published = readdirSync(backup).find((name) => name.startsWith("ownbot-"))!;
  const expectedFiles = fails ? ["SHA256SUMS", "snapshot.tar.age"] : [".complete", "SHA256SUMS", "snapshot.tar.age"];
  expect(readdirSync(join(backup, published)).sort()).toEqual(expectedFiles);
  expect(readdirSync(join(work, "data"))).toEqual([]);
  const log = readFileSync(calls, "utf8");
  expect(log).toMatch(/ start --wait [^\n]+\nrclone /);
  const commands = log.split("\n").filter((line) => line.startsWith("rclone"));
  expect(commands[0]).toContain(`copyto ${join(backup, published, "snapshot.tar.age")}`);
  expect(commands[1]).toContain(" check --download --one-way ");
  if (fails) {
    expect(commands).toHaveLength(2);
  } else {
    expect(commands[2]).toContain(`copyto ${join(backup, published, "SHA256SUMS")}`);
    expect(commands.join("\n")).toContain("purge offsite:ownbot/backups/ownbot-20200101T000000Z-abcdefgh");
    expect(commands.join("\n")).not.toMatch(/purge .*?(unrelated|20200102)/);
  }
});

test("Postgres bootstrap rejects weak credentials before contacting psql", () => {
  const result = spawnSync("/bin/bash", [join(production, "init-postgres.sh")], {
    encoding: "utf8",
    env: { PATH: work, POSTGRES_PASSWORD: "a".repeat(64), OWNBOT_DB_PASSWORD: "weak" },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("distinct 64-character hex strings");
});

test("Postgres bootstrap provisions the app role and extension without interpolating the password", () => {
  const sql = join(work, "bootstrap.sql");
  writeFileSync(join(work, "psql"), '#!/bin/bash\ncat > "$TEST_SQL"\n', { mode: 0o700 });
  const appPassword = "b".repeat(64);
  const result = spawnSync("/bin/bash", [join(production, "init-postgres.sh")], {
    encoding: "utf8",
    env: {
      PATH: `${work}:${process.env.PATH}`,
      TEST_SQL: sql,
      POSTGRES_PASSWORD: "a".repeat(64),
      OWNBOT_DB_PASSWORD: appPassword,
    },
  });
  expect(result.status, result.stderr).toBe(0);
  const commands = readFileSync(sql, "utf8");
  expect(commands).toContain("\\getenv app_password OWNBOT_DB_PASSWORD");
  expect(commands).toContain("CREATE ROLE ownbot LOGIN PASSWORD :'app_password';");
  expect(commands).toContain("ALTER DATABASE ownbot OWNER TO ownbot;");
  expect(commands).toContain("CREATE EXTENSION IF NOT EXISTS vector;");
  expect(commands).not.toContain(appPassword);
});
