import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const scripts = fileURLToPath(new URL("../../../infra/compose/", import.meta.url));
const secret = "synthetic-private-diagnostic";
const counts = "users|1\nbots|0\nthreads|0\nmessages|0\nevents|1\n";
let work: string;
let snapshot: string;

function fixtureCommand(name: string, body: string) {
  writeFileSync(join(work, name), `#!/bin/bash
set -euo pipefail
${body.replaceAll("@{", "${")}
`, { mode: 0o700 });
}

function fixtureFile(command: string, args: string[], cwd: string) {
  const result = spawnSync(command, args, { cwd });
  expect(result.status, result.stderr?.toString()).toBe(0);
  return result.stdout;
}

beforeEach(() => {
  work = mkdtempSync(join(scripts, ".script-test-"));
  snapshot = join(work, "snapshot");
  mkdirSync(join(snapshot, "volumes"), { recursive: true });
  writeFileSync(join(snapshot, "postgres.dump"), "synthetic dump");
  writeFileSync(join(work, "file"), "synthetic archive data");
  const archive = fixtureFile("tar", ["-czf", "-", "file"], work);
  writeFileSync(join(snapshot, "volumes", "ownbot-production_artifacts.tgz"), archive);
  writeFileSync(join(snapshot, "volumes", "ownbot-production_artifacts.labels"),
    "com.docker.compose.project=ownbot-production\ncom.docker.compose.volume=artifacts\ncom.docker.compose.config-hash=old\n\n");
  writeFileSync(join(snapshot, "volumes", "ownbot-production-w-test.tgz"), archive);
  writeFileSync(join(snapshot, "volumes", "ownbot-production-w-test.labels"),
    "ownbot.deployment=production\nownbot.managed=true\n");
  manifest();
  fixtureCommand("docker", String.raw`
printf '%s\n' "$*" >> "$TEST_WORK/calls"
[[ "$1 $2" == '--host unix:///var/run/docker.sock' ]]
shift 2
case "$1 $2" in
  'container ls'|'network ls')
    if [[ "$*" == *"project=ownbot-production"* && @{TEST_PRODUCTION:-} == yes ]]; then printf 'occupied\n'; fi ;;
  'volume ls')
    if [[ "$*" != *--filter* && @{TEST_COLLISION:-} == yes ]]; then printf 'recovery_artifacts\n'; fi
    if [[ "$*" != *--filter* && @{TEST_SMOKE_COLLISION:-} == yes ]]; then printf 'smoke-test_postgres\n'; fi
    if [[ "$*" != *--filter* && -f "$TEST_WORK/managed" ]]; then printf 'ownbot-production-w-test\n'; fi ;;
  'volume create')
    if [[ "@{!#}" == ownbot-production-w-test ]]; then touch "$TEST_WORK/managed"; fi
    printf '%s\n' "@{!#}" ;;
  'volume inspect')
    case "@{!#}" in
      recovery_artifacts) printf '{"com.docker.compose.project":"recovery","com.docker.compose.volume":"artifacts"}\n' ;;
      ownbot-production-w-test)
        if [[ @{TEST_BAD_LABELS:-} == yes ]]; then printf '{}\n'
        else printf '{"ownbot.deployment":"production","ownbot.managed":"true"}\n'; fi ;;
      *) exit 92 ;;
    esac ;;
  'volume rm') rm -f "$TEST_WORK/managed" ;;
  'run --rm')
    [[ "$*" == *'--network none'* && "$*" == *'--numeric-owner'* ]]
    tar -tzf - >/dev/null ;;
  'container inspect')
    case "@{!#}" in
      0a1) printf '%s\n' "@{TEST_MIGRATE:-exited:0}" ;;
      0b2) printf '%s\n' "@{TEST_WORKER:-running:healthy}" ;;
      0c3) printf '%s\n' running:healthy ;;
      *) exit 93 ;;
    esac ;;
  'compose --project-name')
    case "$*" in
      *' config --images postgres') printf 'pgvector/pgvector:test@sha256:%064d\n' 0 ;;
      *' config --quiet') ;;
      *' up -d '*) ;;
      *' ps --all --quiet migrate') printf '0a1\n' ;;
      *' ps --all --quiet worker') printf '0b2\n' ;;
      *' ps --all --quiet api') printf '0c3\n' ;;
      *' exec -T api node -e '*)
        if [[ -f "$TEST_WORK/db-down" ]]; then printf '%s\n' "@{TEST_DOWN_STATUS:-503}"; else printf '200\n'; fi ;;
      *' exec -T postgres awk '*) printf '%s\n' "@{TEST_POSTGRES_IDENTITY:-999:0000000000000000:1}" ;;
      *' exec -T caddy awk '*) printf '%s\n' "@{TEST_CADDY_IDENTITY:-10001:0000000000000400:1}" ;;
      *' exec -T postgres '*)
        while [[ "$1" != postgres ]]; do shift; done
        shift
        OWNBOT_DB_PASSWORD="$TEST_SECRET" exec "$@" ;;
      *' stop postgres') touch "$TEST_WORK/db-down" ;;
      *' start --wait '*postgres) rm "$TEST_WORK/db-down" ;;
      *' down --volumes '*)
        if [[ @{TEST_CLEANUP_FAIL:-} == yes ]]; then printf '%s\n' "$TEST_SECRET" >&2; exit 43; fi ;;
      *) exit 94 ;;
    esac ;;
  *) exit 95 ;;
esac`);
  fixtureCommand("pg_restore", String.raw`
[[ "$(cat)" == 'synthetic dump' ]]
if [[ "$1" == --data-only ]]; then
  [[ "$*" == *'--schema=public'* && "$*" == *'--table=users'* && "$*" == *'--table=events'* ]]
  printf '%s\n' 'COPY public.users (id, name) FROM stdin;' '1\tsample\nname' '\.' \
    'COPY public.bots (id) FROM stdin;' '\.' \
    'COPY public.threads (id) FROM stdin;' '\.' \
    'COPY public.messages (id) FROM stdin;' '\.' \
    'COPY public.events (id) FROM stdin;' 1 '\.'
else
  [[ "$*" == *'--username=ownbot'* && "$*" == *'--host=127.0.0.1'* && "$*" == *'--single-transaction'* ]]
  [[ "$PGPASSWORD" == "$TEST_SECRET" ]]
  if [[ @{TEST_RESTORE_ERROR:-} == yes ]]; then printf '%s\n' "$TEST_SECRET" >&2; exit 42; fi
fi`);
  fixtureCommand("psql", String.raw`
[[ "$PGPASSWORD" == "$TEST_SECRET" && "$*" == *'--username=ownbot'* ]]
if [[ "$*" == *'--file=-'* ]]; then cat > "$TEST_WORK/sql"
elif [[ @{TEST_BAD_COUNTS:-} == yes ]]; then printf 'users|9%s' "@{TEST_COUNTS#users|}"
else printf '%s' "$TEST_COUNTS"; fi`);
  fixtureCommand("ss", "");
  fixtureCommand("curl", String.raw`
printf 'curl %s\n' "$*" >> "$TEST_WORK/calls"
case "@{!#}" in
  http://127.0.0.1:4300/health) printf '%s\n200' "@{TEST_SUPERVISOR:-{\"ready\":true\}}" ;;
  https://staging.example.test/health)
    if [[ ! -f "$TEST_WORK/tls-ready" ]]; then touch "$TEST_WORK/tls-ready"; exit 60; fi
    printf '200' ;;
  https://staging.example.test/) printf '200' ;;
  https://staging.example.test/api/events)
    [[ "$*" == *'--header @-'* ]]
    read -r credential
    [[ "$credential" =~ ^Authorization:\ Bearer\ obd_[A-Za-z0-9_-]{43}$ ]]
    token=@{credential##* }
    digest=$(printf '%s' "$token" | sha256sum)
    grep -Fq "@{digest%% *}" "$TEST_WORK/sql"
    ! grep -Fq "$token" "$TEST_WORK/sql"
    printf 'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n'
    if [[ @{TEST_NO_EVENT:-} != yes ]]; then printf 'event: ready\ndata: \n\n'; fi
    exit 28 ;;
  https://staging.example.test/screen/invalid/websockify)
    [[ "$*" == *'--http1.1'* ]]
    if [[ "$*" == *'Upgrade: websocket'* ]]; then
      printf 'HTTP/1.1 %s\r\nContent-Length: 0\r\n\r\n' "@{TEST_SCREEN_STATUS:-404 Not Found}"
    else
      printf 'HTTP/1.1 404 Not Found\r\nCache-Control: no-store, no-transform\r\n\r\n'
    fi ;;
  *) exit 96 ;;
esac`);
});

afterEach(() => rmSync(work, { recursive: true, force: true }));

function manifest() {
  const volumes = ["ownbot-production_artifacts", "ownbot-production-w-test"];
  writeFileSync(join(snapshot, "SHA256SUMS"), fixtureFile("sha256sum",
    ["postgres.dump", ...volumes.flatMap((name) => [`volumes/${name}.tgz`, `volumes/${name}.labels`])], snapshot));
}

function run(entry: string, args: string[], overrides: Record<string, string> = {}) {
  const command = entry.endsWith(".sh") ? ["bash"] : ["python3", "-B"];
  return spawnSync(command[0]!, [...command.slice(1), join(scripts, entry), ...args], {
    encoding: "utf8",
    timeout: 15_000,
    env: { PATH: `${work}:${process.env.PATH}`, TMPDIR: work, TEST_WORK: work, TEST_COUNTS: counts, TEST_SECRET: secret, ...overrides },
  });
}

function commands() {
  return readFileSync(join(work, "calls"), "utf8");
}

function restore(overrides?: Record<string, string>) {
  return run("restore.py", ["--project", "recovery", snapshot], overrides);
}

function smoke(overrides?: Record<string, string>) {
  return run("production-smoke.py", [
    "--project", "smoke-test", "--timeout", "2", "staging.example.test",
  ], overrides);
}

test("production smoke refuses a root Caddy process and cleans up staging", () => {
  const result = smoke({ TEST_CADDY_IDENTITY: "0:00000000000004c0:1" });
  expect(result.status, result.stderr).toBe(1);
  expect(result.stderr).toContain("caddy did not use the expected runtime user and privileges");
  expect(commands()).toContain(" down --volumes ");
});

test("live production smoke checks the running stack without mutating it", () => {
  const result = run("production-smoke.py", ["--live", "--computers", "--timeout", "2", "staging.example.test"]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Production smoke passed.");
  expect(commands()).toContain("--project-name ownbot-production");
  expect(commands()).toContain("/screen/invalid/websockify");
  expect(commands()).not.toMatch(/ (?:stop|start|up|down) |psql|\/api\/events/);
  expect(existsSync(join(work, "sql"))).toBe(false);
});

test("restore remaps Compose volumes, preserves computer labels, and verifies app role row counts", () => {
  const result = restore();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("users=1");
  expect(result.stdout).toContain("events=1");
  expect(commands()).toMatch(/volume create .*com\.docker\.compose\.project=recovery.*recovery_artifacts/);
  expect(commands()).toMatch(/volume create .*ownbot\.deployment=production.*ownbot-production-w-test/);
  expect(commands()).not.toContain("config-hash");
  expect(commands()).not.toContain(" down ");
  expect(commands()).toContain("app-db pg_restore --no-owner");
  expect(commands()).toContain("postgres sh -c");
});

test("restore rejects an unverified snapshot before contacting Docker", () => {
  writeFileSync(join(snapshot, "postgres.dump"), "corrupt");
  const result = restore();
  expect(result.stderr).toContain("checksum");
  expect(result.status).toBe(1);
  expect(existsSync(join(work, "calls"))).toBe(false);
});

test("restore rejects a manifest that omits an otherwise intact volume archive", () => {
  const file = join(snapshot, "SHA256SUMS");
  writeFileSync(file, readFileSync(file, "utf8").split("\n").filter((line) => !line.endsWith("w-test.tgz")).join("\n"));
  const result = restore();
  expect(result.stderr).toContain("checksum");
  expect(result.status).toBe(1);
  expect(existsSync(join(work, "calls"))).toBe(false);
});

test("restore rejects an existing target volume without removing it", () => {
  const result = restore({ TEST_COLLISION: "yes" });
  expect(result.stderr).toContain("already exists");
  expect(result.status).toBe(1);
  expect(commands()).not.toMatch(/volume create| down /);
});

test.each([
  ["TEST_RESTORE_ERROR", "database restore"],
  ["TEST_BAD_COUNTS", "row counts"],
  ["TEST_BAD_LABELS", "volume labels"],
])("restore tears down the partial target when %s fails", (key, message) => {
  const result = restore({ [key]: "yes" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
  expect(result.stderr).not.toContain(secret);
  expect(commands()).toContain(" down --volumes ");
  expect(commands()).toContain("volume rm ownbot-production-w-test");
});

function encryptedFixture() {
  const encrypted = join(work, "encrypted");
  mkdirSync(encrypted);
  const identity = join(work, "identity");
  writeFileSync(identity, "mock age identity");
  writeFileSync(join(encrypted, "snapshot.tar.age"), fixtureFile("tar", [
    "-cf", "-", "postgres.dump", "volumes", "SHA256SUMS",
  ], snapshot));
  writeFileSync(join(encrypted, "SHA256SUMS"), fixtureFile("sha256sum", ["snapshot.tar.age"], encrypted));
  fixtureCommand("age", String.raw`
[[ "$1 $2" == '--decrypt --identity' && -f "$3" && "$#" == 4 ]]
cat "$4"
if [[ @{TEST_BAD_AGE:-} == yes ]]; then printf '%s\n' "$TEST_SECRET" >&2; exit 1; fi`);
  return [encrypted, identity];
}

test("encrypted drill streams the verified dump and archives and removes the recovered stack", () => {
  const [encrypted, identity] = encryptedFixture();
  const result = run("backup-drill.sh", ["--project", "recovery", "--identity", identity!, encrypted!]);
  expect(result.status, result.stderr).toBe(0);
  expect(commands()).toContain("app-db pg_restore --no-owner");
  expect(commands()).toContain("volume rm ownbot-production-w-test");
  expect(commands()).toContain(" down --volumes ");
  expect(existsSync(join(encrypted!, "postgres.dump"))).toBe(false);
});

test("an age stream that fails at EOF cannot start a drill", () => {
  const [encrypted, identity] = encryptedFixture();
  const result = run("backup-drill.sh", ["--project", "recovery", "--identity", identity!, encrypted!], { TEST_BAD_AGE: "yes" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("decrypt");
  expect(result.stderr).not.toContain(secret);
  expect(existsSync(join(work, "calls"))).toBe(false);
});

test("encrypted drill checks ciphertext before trying to decrypt it", () => {
  const [encrypted, identity] = encryptedFixture();
  writeFileSync(join(encrypted!, "snapshot.tar.age"), "tampered ciphertext");
  const result = run("backup-drill.sh", ["--project", "recovery", "--identity", identity!, encrypted!], { TEST_BAD_AGE: "yes" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Encrypted snapshot checksum");
  expect(existsSync(join(work, "calls"))).toBe(false);
});

test("smoke retries HTTPS, opens SSE and checks the Upgrade route before proving DB recovery", () => {
  const result = smoke();
  expect(result.status, result.stderr).toBe(0);
  const log = commands();
  expect(log).toMatch(/docker-compose.prod.yml .*docker-compose.computers.yml .*up -d/);
  expect(log.match(/https:\/\/staging\.example\.test\/health/g)).toHaveLength(2);
  expect(log).toMatch(/\/api\/events[\s\S]*Upgrade: websocket[\s\S]* stop postgres[\s\S]* start --wait [^\n]*postgres[\s\S]* down --volumes /);
  expect(log).not.toContain("obd_");
});

test.each([
  ["TEST_MIGRATE", "exited:1", "migration"],
  ["TEST_WORKER", "running:starting", "worker"],
  ["TEST_SUPERVISOR", '{"ready":false}', "supervisor"],
  ["TEST_NO_EVENT", "yes", "SSE"],
  ["TEST_SCREEN_STATUS", "502 Bad Gateway", "WebSocket"],
  ["TEST_DOWN_STATUS", "200", "503"],
])("smoke fails closed on %s and shuts down", (key, value, message) => {
  const result = smoke({ [key]: value });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
  expect(commands()).toContain(" down --volumes ");
});

test("smoke refuses an existing production project and reports failed cleanup", () => {
  const occupied = smoke({ TEST_PRODUCTION: "yes" });
  expect(occupied.status).toBe(1);
  expect(occupied.stderr).toContain("already exist");
  expect(commands()).not.toMatch(/ up -d| down /);
  const failed = smoke({ TEST_MIGRATE: "exited:1", TEST_CLEANUP_FAIL: "yes" });
  expect(failed.status).toBe(1);
  expect(failed.stderr).toContain("cleanup");
  expect(failed.stderr).not.toContain(secret);
});

test("smoke refuses an unlabeled existing database volume before startup or cleanup", () => {
  const result = smoke({ TEST_SMOKE_COLLISION: "yes" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("volume already exists");
  expect(commands()).not.toMatch(/ up -d| down /);
});
