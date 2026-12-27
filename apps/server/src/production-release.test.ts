import { spawnSync } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const digest = /^[^@\s]+@sha256:[0-9a-f]{64}$/;

const dockerfiles = globSync(["infra/compose/Dockerfile*", "apps/*/Dockerfile"], { cwd: root })
  .filter((file) => !file.endsWith(".dockerignore"));

test.each(dockerfiles)("pins the external image references in %s", (path) => {
  const dockerfile = read(path);
  const stages = new Set(["scratch"]);
  const args = new Map<string, string>();
  const buildScriptPath = path.replace(/Dockerfile$/, "build-image.sh");
  if (path.startsWith("apps/") && existsSync(join(root, buildScriptPath))) {
    for (const [, name, image] of read(buildScriptPath).matchAll(/^(\w+)=\$\{\w+:-([^}\s]+)\}$/gm)) {
      args.set(name!, image!);
    }
  }
  const unpinned: string[] = [];
  for (const instruction of dockerfile.split("\n")) {
    const line = instruction.trim();
    const arg = /^ARG\s+(\w+)=(\S+)$/i.exec(line);
    if (arg && !args.has(arg[1]!)) args.set(arg[1]!, arg[2]!);
    const stage = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    const from = stage?.[1] ?? /^(?:COPY|RUN)\s+.*?(?:--from=|,from=)([^,\s]+)/i.exec(line)?.[1];
    if (from && !stages.has(from.toLowerCase())) {
      const variable = /^\$\{(\w+)\}$/.exec(from);
      const reference = variable ? args.get(variable[1]!) ?? from : from;
      if (!digest.test(reference)) unpinned.push(reference);
    }
    if (stage?.[2]) stages.add(stage[2].toLowerCase());
  }
  expect(unpinned).toEqual([]);
});

test.each(["docker-compose.prod.yml", "docker-compose.computers.yml"])("pins runtime images in %s", (file) => {
  const compose = read(`infra/compose/${file}`);
  const references = Array.from(compose.matchAll(/^\s*(?:image|SUPERVISOR_(?:PROXY_)?IMAGE):\s*(.+)$/gm), ([, value]) => value!);
  expect(references.length).toBeGreaterThanOrEqual(3);
  for (const reference of references) {
    const requiredDigest = /^\S+@\$\{(OWNBOT_\w+_DIGEST):\?Set \1\}$/;
    expect(digest.test(reference) || requiredDigest.test(reference), reference).toBe(true);
  }
});

test("production Postgres and Caddy have bounded resources and explicit writable mounts", () => {
  const compose = read("infra/compose/docker-compose.prod.yml");
  const service = (name: string) => compose.split(`\n  ${name}:\n`)[1]?.split(/^  \w|^\S/m)[0] ?? "";
  const postgres = service("postgres");
  const caddy = service("caddy");
  for (const config of [postgres, caddy]) {
    expect(config).toContain("cap_drop: [ALL]");
    expect(config).toContain("security_opt: [no-new-privileges:true]");
    expect(config).toContain("read_only: true");
    expect(config).toMatch(/tmpfs:\n(?: +-[^\n]+\n)* + - \/tmp:/);
  }
  expect(postgres).toContain("user: postgres");
  expect(postgres).not.toContain("cap_add:");
  expect(postgres).toContain("pids_limit: 256");
  expect(postgres).toContain("mem_limit: ${OWNBOT_POSTGRES_MEMORY_LIMIT:-1g}");
  expect(postgres).toContain("/var/run/postgresql:uid=999,gid=999");
  expect(postgres).toContain("postgres:/var/lib/postgresql/data");
  expect(caddy).toContain("cap_add: [NET_BIND_SERVICE, SETUID, SETGID]");
  expect(caddy).toContain("pids_limit: 128");
  expect(caddy).toContain("mem_limit: ${OWNBOT_CADDY_MEMORY_LIMIT:-256m}");
  expect(caddy).toContain("/config:uid=10001,gid=10001");
  expect(caddy).toContain("caddy_data:/data");
  const edge = read("infra/compose/Dockerfile").split(" AS edge\n")[1];
  expect(edge).toContain('ENTRYPOINT ["/usr/local/bin/ownbot-caddy-entrypoint"]');
  expect(edge).toContain("COPY --chmod=0755 infra/compose/caddy-entrypoint.sh /usr/local/bin/ownbot-caddy-entrypoint");
  expect(edge).toContain("COPY --from=edge-launcher /usr/local/bin/ownbot-caddy-start /usr/local/bin/ownbot-caddy-start");
  expect(read("infra/compose/caddy-entrypoint.sh")).toMatch(/^exec ownbot-caddy-start "\$@"$/m);
  expect(edge).toContain("chown 10001:10001 /data /config");
});

const workflow = read(".github/workflows/publish-image.yml");

function workflowStep(name: string) {
  const step = workflow.split(`      - name: ${name}\n`)[1]?.split(/^      - |^  [\w-]+:\n/m)[0];
  const script = step?.split("        run: |\n")[1];
  expect(script, name).toBeDefined();
  return script!;
}

test("production publishing depends on the release gate and runs only for version tag pushes", () => {
  expect(workflow.match(/^on:\n([\s\S]*?)\n\S/m)?.[1]?.trim()).toBe("push:\n    tags: ['v*']");
  const job = (name: string) => workflow.split(new RegExp(`^  ${name}:\n`, "m"))[1]?.split(/^  [\w-]+:\n/m)[0];
  expect(job("build")).toMatch(/^    needs: release$/m);
  expect(job("publish")).toMatch(/^    needs: \[release, build\]$/m);
  for (const name of ["build", "publish"]) expect(job(name)).not.toMatch(/^    if:/m);
});

test("the release gate fails closed on invalid tags, off-main commits, and missing or unsuccessful CI", () => {
  const script = workflowStep("Require a release tag on main with successful CI");
  const work = mkdtempSync(join(tmpdir(), "ownbot-release-test-"));
  try {
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: work, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    git("init", "-q", "--template=");
    const commitArgs = ["-c", "user.name=Release test", "-c", "user.email=release@example.test", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm"];
    git(...commitArgs, "Commit on main");
    const commit = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", commit);
    git("tag", "v1.2.3", commit);
    git(...commitArgs, "Commit outside main");
    const otherCommit = git("rev-parse", "HEAD");
    git("tag", "v1.2.4", otherCommit);

    writeFileSync(join(work, "gh"), `#!/bin/bash
set -eu
test "$*" = "api --method GET repos/ownbot/test/actions/workflows/ci.yml/runs -f branch=main -f event=push -f head_sha=$TEST_COMMIT -F per_page=1"
printf '%s\\n' "$TEST_RUNS"
test "$TEST_API_ERROR" != yes
`, { mode: 0o700 });
    const output = join(work, "output");
    const successfulRun = { head_sha: commit, head_branch: "main", event: "push", status: "completed", conclusion: "success" };
    const runGate = (overrides: Record<string, string> = {}, runs: object[] = [successfulRun]) => {
      writeFileSync(output, "");
      return spawnSync("bash", ["-c", script], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: `${work}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "ownbot/test",
          GITHUB_REF: "refs/tags/v1.2.3",
          GITHUB_REF_NAME: "v1.2.3",
          GITHUB_REF_TYPE: "tag",
          GITHUB_SHA: commit,
          GITHUB_OUTPUT: output,
          TEST_API_ERROR: "no",
          TEST_COMMIT: commit,
          TEST_RUNS: JSON.stringify({ workflow_runs: runs }),
          ...overrides,
        },
      });
    };
    const result = runGate();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(output, "utf8")).toBe(`version=v1.2.3\ncommit=${commit}\n`);

    const nonReleaseTag = "nightly";
    git("tag", nonReleaseTag, commit);
    const failures = [
      runGate({ GITHUB_REF_TYPE: "branch" }),
      runGate({ GITHUB_REF: `refs/tags/${nonReleaseTag}`, GITHUB_REF_NAME: nonReleaseTag }),
      runGate({ GITHUB_REF: "refs/tags/vmissing", GITHUB_REF_NAME: "vmissing" }),
      runGate({ GITHUB_SHA: otherCommit }),
      runGate({ GITHUB_REF: "refs/tags/v1.2.4", GITHUB_REF_NAME: "v1.2.4", GITHUB_SHA: otherCommit }),
      runGate({ TEST_API_ERROR: "yes" }),
      runGate({}, []),
      runGate({}, [{ ...successfulRun, head_sha: otherCommit }]),
      runGate({}, [{ ...successfulRun, head_branch: "other" }]),
      runGate({}, [{ ...successfulRun, event: "pull_request" }]),
      runGate({}, [{ ...successfulRun, status: "in_progress", conclusion: null }]),
      runGate({}, [{ ...successfulRun, conclusion: "failure" }]),
    ];
    for (const failure of failures) expect(failure.status, failure.stderr).toBe(1);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("the release manifest exports the complete digest set used by production Compose", () => {
  const manifestJob = workflow.split(/^  manifest:\n/m)[1]?.split(/^  [\w-]+:\n/m)[0];
  expect(manifestJob).toMatch(/^    needs: \[release, publish\]$/m);
  expect(manifestJob).not.toMatch(/^    if:/m);
  const upload = manifestJob?.split("      - name: Upload the release manifest\n")[1];
  expect(upload).toContain("uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02");
  expect(upload).toContain("name: release-manifest-${{ needs.release.outputs.version }}-${{ github.run_attempt }}");
  expect(upload).toContain("path: release-manifest.txt");
  expect(upload).toContain("if-no-files-found: error");
  expect(upload).not.toMatch(/^        if:/m);

  const script = workflowStep("Write the release digest set");
  const work = mkdtempSync(join(tmpdir(), "ownbot-release-test-"));
  try {
    const compose = read("infra/compose/docker-compose.prod.yml") + read("infra/compose/docker-compose.computers.yml");
    const outputs = ["app", "edge", "supervisor", "agent_computer", "egress_proxy"];
    const keys = outputs.map((output) => `OWNBOT_${output.toUpperCase()}_DIGEST`);
    const composeKeys = [...compose.matchAll(/@\$\{(OWNBOT_\w+_DIGEST):\?/g)].map(([, key]) => key);
    expect(new Set(composeKeys)).toEqual(new Set(keys));
    for (const [index, output] of outputs.entries()) {
      expect(manifestJob).toContain(`${keys[index]}: \${{ needs.publish.outputs.${output} }}`);
    }
    const digests = Object.fromEntries(keys.map((key, index) => [key, `sha256:${String(index).repeat(64)}`]));
    const manifestPath = join(work, "release-manifest.txt");
    const summaryPath = join(work, "summary");
    const runManifest = (overrides: Record<string, string | undefined> = {}) => spawnSync("bash", ["-c", script], {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GITHUB_STEP_SUMMARY: summaryPath,
        GITHUB_REPOSITORY: "OwnBot/Test",
        VERSION: "v1.2.3",
        COMMIT: "a".repeat(40),
        ...digests,
        ...overrides,
      },
    });
    for (const [key, value] of [
      ["OWNBOT_SUPERVISOR_DIGEST", undefined],
      ["OWNBOT_AGENT_COMPUTER_DIGEST", ""],
      ["OWNBOT_EGRESS_PROXY_DIGEST", "sha256:bad"],
    ] as const) {
      const invalid = runManifest({ [key]: value });
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain(`Missing or invalid ${key}`);
      expect(existsSync(manifestPath)).toBe(false);
      expect(existsSync(summaryPath)).toBe(false);
    }
    const result = runManifest();
    expect(result.status, result.stderr).toBe(0);
    const manifest = readFileSync(manifestPath, "utf8");
    expect(manifest).toBe([
      "# Release v1.2.3",
      `# Commit ${"a".repeat(40)}`,
      "OWNBOT_IMAGE_PREFIX=ghcr.io/ownbot/test",
      ...Object.entries(digests).map(([key, value]) => `${key}=${value}`),
      "",
    ].join("\n"));
    expect(readFileSync(summaryPath, "utf8")).toBe(`\`\`\`dotenv\n${manifest}\`\`\`\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("the release gate protects existing public release pins before any image is built", () => {
  const release = workflow.split(/^  release:\n/m)[1]?.split(/^  [\w-]+:\n/m)[0] ?? "";
  expect(release.indexOf("Protect already published release pins")).toBeGreaterThan(0);
  expect(workflow.indexOf("Protect already published release pins")).toBeLessThan(workflow.indexOf("Build and push attested image by digest"));
  expect(workflow.split("Protect already published release pins")).toHaveLength(2);
});

test("the release workflow attaches the manifest and does not overwrite an existing asset", () => {
  const script = workflowStep("Publish the public release manifest");
  const work = mkdtempSync(join(tmpdir(), "ownbot-release-test-"));
  try {
    writeFileSync(join(work, "release-manifest.txt"), "synthetic release manifest\n");
    writeFileSync(join(work, "gh"), `#!/bin/bash
set -eu
printf '%s\\n' "$*" >> calls
case "$2" in
  view)
    case "$TEST_ASSET" in
      absent) exit 1 ;;
      missing) ;;
      *) printf 'release-manifest.txt\\n' ;;
    esac ;;
  download)
    if [[ "$TEST_ASSET" == same ]]; then cat release-manifest.txt; else printf 'changed\\n'; fi ;;
  create|upload) ;;
  *) exit 98 ;;
esac
`, { mode: 0o700 });
    const run = (asset: string, version = "v1.2.3") => {
      writeFileSync(join(work, "calls"), "");
      const result = spawnSync("bash", ["-c", script], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: `${work}:${process.env.PATH}`,
          GITHUB_REPOSITORY: "OwnBot/Test",
          VERSION: version,
          TEST_ASSET: asset,
        },
      });
      return { result, calls: readFileSync(join(work, "calls"), "utf8") };
    };
    const stable = run("absent");
    expect(stable.result.status, stable.result.stderr).toBe(0);
    expect(stable.calls).toContain("release create v1.2.3 release-manifest.txt --repo OwnBot/Test --verify-tag");
    expect(stable.calls).not.toContain("--prerelease");
    const prerelease = run("absent", "v1.2.3-rc1");
    expect(prerelease.result.status, prerelease.result.stderr).toBe(0);
    expect(prerelease.calls).toContain("--prerelease --latest=false");
    expect(run("missing").calls).toContain("release upload v1.2.3 release-manifest.txt");
    expect(run("same").result.status).toBe(0);
    const changed = run("changed");
    expect(changed.result.status).toBe(1);
    expect(changed.calls).not.toMatch(/release (?:create|upload)/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
