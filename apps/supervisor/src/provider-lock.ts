import { isDeepStrictEqual } from "node:util";
import { ownerProviderHomeLabels, ownerProviderHomeName } from "./provider-home-store.ts";
import { ACP_PROVIDER_ARGS, CODEX_CONFIG_FLAGS, OPENAI_GATEWAY_ORIGIN, OwnerGatewayProviderSchema, PI_GATEWAY_UPSTREAMS, type ProviderId } from "../../../packages/contracts/src/providers.ts";
import { AGENT_NAMED_KEY, OPENCODE_GO_KEY } from "../../../packages/contracts/src/sandbox.ts";
import { HERMES_WHEELS } from "./hermes-wheels.ts";
import { compareProviderVersions } from "./provider-versions.ts";
export const PROVIDER_HOME = "/opt/ownbot/provider-home";
export const PROVIDER_RUNTIME = "/opt/ownbot/provider-runtime";
export const TEAM_LOGIN_SUBPATH = ".ownbot-team-login";

export type ProviderArtifact = { url: string } & (
  { sha256: string; sha512?: never } | { sha512: string; sha256?: never }
);

export interface ProviderConfigMount {
  targets: readonly string[];
  file?: { name: string; content: string };
}

/** Search capabilities of the pinned CLI using OwnBot's launch settings. */
export type NativeWebSearch =
  | { mode: "server" | "none" | "provider-config" | "unverified" }
  | { mode: "config"; env: readonly string[]; hosts: readonly string[] };

export interface ProviderRelease {
  id: ProviderId;
  version: string;
  artifacts: Record<"x64" | "arm64", ProviderArtifact>;
  entry: string;
  strip: number;
  catalog: { protocol: "acp" | "codex" | "claude" | "pi" | "muse"; args: readonly string[]; headless?: true; settleMs?: number };
  /** The CLI's own sign-in command (run in a TTY of the account computer); absent: key or ACP sign-in only. */
  login?: readonly string[];
  /** The ACP sign-in of an agent without a sign-in command (apps/agent-computer acp-sign-in.ts). */
  acpSignIn?: { methodId: string; args: readonly string[] };
  /** The device-code sign-in of a Muse Session Protocol host (apps/agent-computer msp-sign-in.ts). */
  mspSignIn?: true;
  /**
   * What the sign-in command prints for a sign-in finished in the user's own browser: "device", a page
   * and a code to confirm there (the CLI waits for the approval); "link", a page that signs the CLI
   * in by itself; "paste", a page that gives the user a code to paste into the CLI. Claude and Codex
   * have rules of their own.
   */
  loginFlow?: "device" | "link" | "paste";
  /** Extra environment of the sign-in command only. */
  loginEnv?: readonly string[];
  /** Exits 0 once signed in; absent: signed in when the home volume holds anything besides OwnBot's files. */
  status?: readonly string[];
  /** Prints a JSON array of saved accounts; a non-empty array means signed in. */
  statusJson?: readonly string[];
  /** Signed in once this file of the home volume is not empty (a CLI without a status command). */
  signedInFile?: string;
  /**
   * A Python application: `artifacts` is a relocatable CPython (python/), then its source (app/) and
   * each wheel (site-packages/) are verified and installed one by one, and `entry` is a launcher that
   * runs `main` of `module` in isolated mode. `check` is a self-test the installer runs offline.
   */
  python?: { source: ProviderArtifact; wheels: Readonly<Record<"x64" | "arm64", readonly ProviderArtifact[]>>; module: string; check: readonly string[] };
  /** A single executable instead of a .tar.gz archive. */
  format?: "binary";
  /** The CLI prints no version to compare (its build id differs from the release name). */
  skipVersionCheck?: true;
  /** Usable without signing in (OpenCode's free models): ready once installed, nothing to connect. */
  signInOptional?: true;
  /** All hosts needed by a direct session or sign-in. */
  hosts: readonly string[];
  /** Provider model, sign-in and credential endpoints. */
  credentialHosts: readonly string[];
  /** Non-credential hosts used by native tools or public provider services. */
  publicHosts: readonly string[];
  nativeWebSearch: NativeWebSearch;
  home: readonly string[];
  key?: string;
  /** This release can run with just the owner-managed API key and an empty, separate home. */
  teamKeyOnly?: true;
  isolation: { mounts: readonly ProviderConfigMount[]; probe?: "codex-config" | "opencode-permissions" | "acp-mode" };
}

export function claudeArtifactUrl(arch: "x64" | "arm64", packageVersion: string) {
  const name = `claude-agent-sdk-linux-${arch}`;
  return `https://registry.npmjs.org/@anthropic-ai/${name}/-/${name}-${packageVersion}.tgz`;
}
const piExtension = "/opt/ownbot/apps/agent-computer/src/pi-extension.ts";
const PI_ENV = [`PI_CODING_AGENT_DIR=${PROVIDER_HOME}/.pi/agent`, "PI_SKIP_VERSION_CHECK=1", "PI_TELEMETRY=0", "PI_OFFLINE=1"];
const PI_RUNTIME = {
  version: "1.1.0", entry: "pi", strip: 1, teamKeyOnly: true,
  // Pi has no sign-in command and writes an empty auth.json at every start: only the saved key counts.
  signedInFile: `${PROVIDER_HOME}/.ownbot-api-key`,
  catalog: { protocol: "pi", args: [
    "--mode", "rpc", "--no-session", "--no-tools", "--no-approve", "--no-extensions", "--no-mcp",
    "--extension", piExtension,
  ] },
  artifacts: {
    x64: { url: "https://github.com/earendil-works/pi/releases/download/v1.1.0/pi-linux-x64.tar.gz", sha256: "3faa94666cd3849d37af320ff749407d0271b07a9b94f420c87e30866e10e289" },
    arm64: { url: "https://github.com/earendil-works/pi/releases/download/v1.1.0/pi-linux-arm64.tar.gz", sha256: "f3b0cac459f9df5420e4e48b48e95d81bfab57b701dd3fe4b08fda7d11d27dab" },
  },
} satisfies Pick<ProviderRelease, "version" | "entry" | "strip" | "teamKeyOnly" | "signedInFile" | "catalog" | "artifacts">;
const codexFlags = CODEX_CONFIG_FLAGS;
// Claude Agent SDK 0.3.263 uses the same flags for settingSources: [] and strictMcpConfig: true.
const claudeConfigFlags = ["--setting-sources=", "--strict-mcp-config"];
const OPENCODE_CONFIG = "/opt/ownbot/opencode-config";
/** Antigravity takes its folders as flags (it ignores GEMINI_HOME); the adapter passes the same. */
const ANTIGRAVITY_ARGS = ACP_PROVIDER_ARGS.antigravity;
const acpCatalog = (id: keyof typeof ACP_PROVIDER_ARGS) => ({ protocol: "acp" as const, args: ACP_PROVIDER_ARGS[id] });

type ProviderReleaseDefinition = Omit<ProviderRelease, "hosts" | "publicHosts"> & { publicHosts?: readonly string[] };

// Each release lists its publisher URL and the SHA-256 of the published artifact.
// Keep each retained version available to resolve installed runtime volumes.
export const PROVIDER_RELEASES: readonly ProviderRelease[] = ([
  {
    id: "claude", version: "2.1.263", entry: "claude", strip: 1,
    nativeWebSearch: { mode: "server" },
    artifacts: {
      x64: { url: "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-x64/-/claude-agent-sdk-linux-x64-0.3.263.tgz", sha256: "f07fcb22da213dae5c03bdc01c37f4cc0588441e1128220102fdeb8f25f4dd63" },
      arm64: { url: "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-arm64/-/claude-agent-sdk-linux-arm64-0.3.263.tgz", sha256: "9636bbd457bddc1fc696f4c095e5910e1ddc8dce19265b90fa61b10282ee7a13" },
    },
    isolation: { mounts: [] },
    catalog: { protocol: "claude", args: [
      ...claudeConfigFlags, "--print", "--verbose", "--input-format", "stream-json",
      "--output-format", "stream-json", "--tools", "",
    ] },
    login: [...claudeConfigFlags, "auth", "login"],
    status: [...claudeConfigFlags, "auth", "status"],
    credentialHosts: ["api.anthropic.com", "claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com"],
    // The account files sit directly in the mounted home. With HOME alone the CLI looks in ~/.claude and
    // reports a signed-in account as signed out. OwnBot supplies the bot's saved memory.
    home: [`CLAUDE_CONFIG_DIR=${PROVIDER_HOME}`, "DISABLE_AUTOUPDATER=1", "DISABLE_TELEMETRY=1", "DISABLE_ERROR_REPORTING=1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"],
    key: "ANTHROPIC_API_KEY",
    teamKeyOnly: true,
  },
  {
    id: "codex", version: "0.160.1", entry: "bin/codex", strip: 0,
    nativeWebSearch: { mode: "server" },
    artifacts: {
      x64: { url: "https://github.com/openai/codex/releases/download/rust-v0.160.1/codex-package-x86_64-unknown-linux-musl.tar.gz", sha256: "340801565906a7028f6baaa9ab6853addaef221f0016a1417a7c1ffdd96c21f0" },
      arm64: { url: "https://github.com/openai/codex/releases/download/rust-v0.160.1/codex-package-aarch64-unknown-linux-musl.tar.gz", sha256: "dff0954438fa455c2197ddb1f421d8d68625d98de610f76bedb6e5bc837ea35b" },
    },
    catalog: { protocol: "codex", args: [
      ...codexFlags, "-c", "features.hooks=false", "-c", "features.plugins=false", "-c", "features.apps=false",
      "app-server",
    ] },
    isolation: { probe: "codex-config", mounts: [
      {
        targets: [`${PROVIDER_HOME}/config.toml`],
        file: { name: "config.toml", content: '# OwnBot manages CLI settings.\napproval_policy = "on-request"\n[projects."/workspace"]\ntrust_level = "untrusted"\n' },
      },
      { targets: [`${PROVIDER_HOME}/rules`, "/workspace/.codex"] },
    ] },
    login: [...codexFlags, "login", "--device-auth"], status: [...codexFlags, "login", "status"],
    credentialHosts: ["auth.openai.com", "chatgpt.com", "api.openai.com"],
    home: [`CODEX_HOME=${PROVIDER_HOME}`],
    // With the key, Codex uses CODEX_KEY_FLAGS: an OpenAI provider that reads OPENAI_API_KEY.
    key: "OPENAI_API_KEY",
    teamKeyOnly: true,
  },
  {
    id: "opencode", version: "2.4.4", entry: "bin/opencode", strip: 1,
    // Disable project and Claude compatibility discovery. Global .agents is independent.
    // https://github.com/anomalyco/opencode/blob/v2.4.4/packages/cli/src/server-process.ts#L117-L139
    isolation: { probe: "opencode-permissions", mounts: [
      { targets: [OPENCODE_CONFIG, `${PROVIDER_HOME}/.agents`] },
    ] },
    catalog: { ...acpCatalog("opencode"), headless: true, settleMs: 3_200 },
    artifacts: {
      x64: { url: "https://registry.npmjs.org/@opencode/cli-linux-x64/-/cli-linux-x64-2.4.4.tgz", sha256: "199f7fedf5d86784d2143a1d2315a38dd1f1f98431acac2caf96e01391fed251" },
      arm64: { url: "https://registry.npmjs.org/@opencode/cli-linux-arm64/-/cli-linux-arm64-2.4.4.tgz", sha256: "442f7da51e81ce8e56a3006452e5a1dd6d9cfdf0057e094023bbc0c978c04d45" },
    },
    // Free models work without an account; an account adds the owner's OpenCode models.
    signInOptional: true, key: OPENCODE_GO_KEY, teamKeyOnly: true,
    login: ["auth", "login", "opencode", "--standalone", "--method", "device"], loginEnv: ["BROWSER=true"], loginFlow: "device",
    statusJson: ["auth", "list", "--standalone", "--format", "json"],
    // OpenCode 2 loads its model catalog from models.opencode.ai at start; blocked, the run never reached the model.
    credentialHosts: ["opencode.ai", "api.opencode.ai", "auth.opencode.ai"],
    publicHosts: ["models.opencode.ai"],
    nativeWebSearch: {
      mode: "config",
      // The CLI calls Exa directly, so restricted Web access needs this exact MCP host.
      hosts: ["mcp.exa.ai"],
      env: [`${OPENCODE_GO_KEY}=${JSON.stringify({
        websearch: { provider: "exa" },
        permissions: ["shell", "edit", "websearch"].map((action) => ({ action, resource: "*", effect: "ask" })),
      })}`],
    },
    home: [
      `XDG_DATA_HOME=${PROVIDER_HOME}`, "OPENCODE_DISABLE_AUTOUPDATE=true", "DO_NOT_TRACK=1",
      `OPENCODE_CONFIG_DIR=${OPENCODE_CONFIG}`, "OPENCODE_DISABLE_PROJECT_CONFIG=1", "OPENCODE_DISABLE_CLAUDE_CODE=1",
    ],
  },
  // ACP agent releases pin the upstream artifact and checksum for each supported architecture.
  {
    id: "cursor", version: "2026.09.28-64d2043", entry: "cursor-agent", strip: 1, skipVersionCheck: true,
    nativeWebSearch: { mode: "provider-config" },
    // https://forum.cursor.com/t/granular-approval-options-for-terminal-commands-and-mcp-tool-calls/163631/5
    // https://forum.cursor.com/t/skills-in-agents-skills-are-not-loaded-by-the-cli/155358/11
    isolation: { probe: "acp-mode", mounts: [
      { targets: ["/workspace/.cursor", "/workspace/.agents", `${PROVIDER_HOME}/.agents`] },
    ] },
    catalog: acpCatalog("cursor"),
    artifacts: {
      x64: { url: "https://downloads.cursor.com/lab/2026.09.28-64d2043/linux/x64/agent-cli-package.tar.gz", sha256: "6e4cd936a4866b8a77c50ff51a564460d715772fabc477a01aa0f0455d9559f0" },
      arm64: { url: "https://downloads.cursor.com/lab/2026.09.28-64d2043/linux/arm64/agent-cli-package.tar.gz", sha256: "c737599b27d3d8d6743c72b487204e335f3a8ea2fdbaf18302ee207a646ffd8d" },
    },
    login: ["login"], loginEnv: ["NO_OPEN_BROWSER=1"], loginFlow: "link",
    // `status` exits 0 when signed out, and the CLI writes other files at every start.
    signedInFile: `${PROVIDER_HOME}/.config/cursor/auth.json`,
    credentialHosts: ["cursor.com", "api2.cursor.sh", "api3.cursor.sh"],
    home: [],
    key: "CURSOR_API_KEY",
  },
  {
    id: "cline", version: "3.0.68", entry: "bin/cline", strip: 1,
    nativeWebSearch: { mode: "unverified" },
    isolation: { mounts: [] },
    catalog: acpCatalog("cline"),
    artifacts: {
      x64: { url: "https://registry.npmjs.org/@cline/cli-linux-x64/-/cli-linux-x64-3.0.68.tgz", sha256: "a979929090eb9a934b3907e2cf519368964d6a35e96079d6db4fc89caad98ab1" },
      arm64: { url: "https://registry.npmjs.org/@cline/cli-linux-arm64/-/cli-linux-arm64-3.0.68.tgz", sha256: "5e0ad56ba4c494c437f6dcdc2557c165478e05e1800e1fe6f7d476e4fd4c84f2" },
    },
    // Without a provider `auth` opens a setup menu. WorkOS issues the device code.
    login: ["auth", "-p", "cline"], loginEnv: ["BROWSER=true"], loginFlow: "device",
    credentialHosts: ["authkit.cline.bot", "app.cline.bot", "api.cline.bot", "api.workos.com"],
    home: ["CLINE_SESSION_BACKEND_MODE=local", "CLINE_NO_AUTO_UPDATE=1", "DO_NOT_TRACK=1"],
  },
  {
    id: "kimi", version: "1.52.0", entry: "kimi", strip: 1,
    nativeWebSearch: { mode: "server" },
    isolation: { mounts: [] },
    catalog: acpCatalog("kimi"),
    artifacts: {
      x64: { url: "https://github.com/MoonshotAI/kimi-cli/releases/download/1.52.0/kimi-1.52.0-x86_64-unknown-linux-gnu-onedir.tar.gz", sha256: "23d11d2cbe5211beb7d7cc7552e92fa2268021eaca58a7482852e60b16fc148f" },
      arm64: { url: "https://github.com/MoonshotAI/kimi-cli/releases/download/1.52.0/kimi-1.52.0-aarch64-unknown-linux-gnu-onedir.tar.gz", sha256: "61c49cd8d3aa92d91939f2b72b8fc448d59565ed769e6a9ff8afc64a899f2bf0" },
    },
    // `login --json` prints the device page and code as a JSON event. A code confirmed elsewhere must
    // not open a browser here (Python's webbrowser runs BROWSER).
    login: ["login", "--json"], loginEnv: ["BROWSER=true"], loginFlow: "device",
    // Kimi creates other state on startup, so readiness checks its credential file.
    signedInFile: `${PROVIDER_HOME}/.kimi/credentials/kimi-code.json`,
    credentialHosts: ["www.kimi.com", "auth.kimi.com", "api.kimi.com", "api.moonshot.ai", "api.moonshot.cn"],
    home: ["KIMI_CLI_NO_AUTO_UPDATE=1", "KIMI_DISABLE_TELEMETRY=1"],
  },
  {
    id: "devin", version: "3000.14.30821", entry: "bin/devin", strip: 0,
    nativeWebSearch: { mode: "unverified" },
    isolation: { mounts: [] },
    catalog: acpCatalog("devin"),
    artifacts: {
      x64: { url: "https://static.devin.ai/cli/3000.14.30821/devin-3000.14.30821-x86_64-unknown-linux.tar.gz", sha256: "4dc43e3e4388bace60fe2aa8010cbb399402e724892d7175845b1cdef00e7ddb" },
      arm64: { url: "https://static.devin.ai/cli/3000.14.30821/devin-3000.14.30821-aarch64-unknown-linux.tar.gz", sha256: "3deb8af6b026060e975ed371936e139818020e5dc5abbcba07cde039f473a5a5" },
    },
    acpSignIn: { methodId: "devin-browser", args: ACP_PROVIDER_ARGS.devin },
    credentialHosts: ["devin.ai", "app.devin.ai", "api.devin.ai"],
    home: [],
  },
  {
    // `copilot --version` unpacks its bundled package into HOME first, which the offline installer's
    // small scratch home cannot hold (ENOSPC); the archive is already verified by its sha256.
    id: "copilot", version: "1.0.105", entry: "copilot", strip: 0, skipVersionCheck: true,
    nativeWebSearch: { mode: "unverified" },
    isolation: { mounts: [] },
    catalog: acpCatalog("copilot"),
    artifacts: {
      x64: { url: "https://github.com/github/copilot-cli/releases/download/v1.0.105/copilot-linux-x64.tar.gz", sha256: "aba1f06f27bc0447656647f76e0a4cf58b4b2a341c75ff04a750982b6aeb6bd2" },
      arm64: { url: "https://github.com/github/copilot-cli/releases/download/v1.0.105/copilot-linux-arm64.tar.gz", sha256: "e7b488cc04ac3e2ed800e1bf0aace33ada42dcf167529b3d2f48a61e1535a847" },
    },
    login: ["login", "--device-code"], loginFlow: "device",
    credentialHosts: ["github.com", "api.github.com", "api.githubcopilot.com", "api.individual.githubcopilot.com"],
    home: ["COPILOT_AUTO_UPDATE=false"],
    key: "COPILOT_GITHUB_TOKEN",
  },
  {
    id: "mistral", version: "3.1.0", entry: "vibe-acp", strip: 1,
    nativeWebSearch: { mode: "server" },
    isolation: { mounts: [] },
    catalog: { ...acpCatalog("mistral"), settleMs: 600 },
    artifacts: {
      x64: { url: "https://github.com/mistralai/mistral-vibe/releases/download/v3.1.0/vibe-acp-linux-x86_64-3.1.0.tar.gz", sha256: "31e03174516ddc1b8dc2a229a3085ba59a50f4b380753a510ebb204730da4def" },
      arm64: { url: "https://github.com/mistralai/mistral-vibe/releases/download/v3.1.0/vibe-acp-linux-aarch64-3.1.0.tar.gz", sha256: "96276b6d7cc49473e48a79f95c397a05dc7f8b1d5c459893562e0dd533112074" },
    },
    acpSignIn: { methodId: "browser-auth", args: ACP_PROVIDER_ARGS.mistral },
    loginEnv: ["VIBE_CLI_OIDC_ENABLED=0"],
    credentialHosts: ["api.mistral.ai", "console.mistral.ai"],
    home: [`VIBE_HOME=${PROVIDER_HOME}/.vibe`, "VIBE_ENABLE_TELEMETRY=0"],
    key: "MISTRAL_API_KEY",
  },
  {
    id: "grok", version: "1.0.22", entry: "grok", strip: 0, format: "binary",
    nativeWebSearch: { mode: "server" },
    isolation: { mounts: [] },
    catalog: acpCatalog("grok"),
    artifacts: {
      x64: { url: "https://x.ai/cli/grok-1.0.22-linux-x86_64", sha256: "ad2510e8d7edcfe04fbdd25fa0f19dd1fb5babc8b238532b06e4bf3548d210ad" },
      arm64: { url: "https://x.ai/cli/grok-1.0.22-linux-aarch64", sha256: "85ca59e425db9040451ff37b89c865772be2ccf949638702c3c0d1c2210e0963" },
    },
    login: ["--no-auto-update", "login", "--device-auth"], loginFlow: "device",
    credentialHosts: ["accounts.x.ai", "auth.x.ai", "api.x.ai", "grok.com", "cli-chat-proxy.grok.com"],
    home: [`GROK_HOME=${PROVIDER_HOME}`, "GROK_DISABLE_AUTOUPDATER=1", "GROK_TELEMETRY_ENABLED=false"],
    key: "XAI_API_KEY",
  },
  {
    id: "antigravity", version: "1.5.4", entry: "antigravity", strip: 0,
    nativeWebSearch: { mode: "server" },
    isolation: { probe: "acp-mode", mounts: [
      { targets: ["/workspace/.agents", "/workspace/.agent", "/workspace/_agents", "/workspace/_agent", "/workspace/.gemini"] },
    ] },
    catalog: acpCatalog("antigravity"),
    artifacts: {
      x64: { url: "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.4/agy_cli_linux_x64.tar.gz", sha256: "96cccfec6f205db8fa4016531bda1567827f1d056095238735af6b8b55a7f7d6" },
      arm64: { url: "https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.4/agy_cli_linux_arm64.tar.gz", sha256: "aa8870d1b93b646ed52fd0862752b3ec8c5e91afd22d943eb2a9a0b0671fd939" },
    },
    // ACP authenticate needs a display; acp --login prints the Google link and reads the pasted code.
    login: ["acp", "--login", ...ANTIGRAVITY_ARGS.slice(1)], loginFlow: "paste",
    // The 1.5 CLI keeps its Google sign-in in its app-data folder; its other files appear at any start.
    signedInFile: `${PROVIDER_HOME}/antigravity-acp/antigravity-oauth-token`,
    // Antigravity 1.5.4 loads its plan and models from daily-cloudcode-pa (its logs: "Request rejected by proxy").
    credentialHosts: ["accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com", "generativelanguage.googleapis.com"],
    home: [`GEMINI_HOME=${PROVIDER_HOME}`, "WSL_DISTRO_NAME=OwnBot", "AGY_CLI_DISABLE_AUTO_UPDATE=true"],
    key: "GEMINI_API_KEY",
  },
  // Pi signs in with a key for one of the providers it serves (NAME=value), and
  // the key-only providers that run on Pi with OwnBot's extension (apps/agent-computer pi-extension.ts).
  {
    id: "pi", ...PI_RUNTIME,
    nativeWebSearch: { mode: "none" },
    isolation: { mounts: [] },
    credentialHosts: [
      "api.anthropic.com", "api.openai.com", "generativelanguage.googleapis.com", "api.deepseek.com", "api.mistral.ai",
      "api.groq.com", "api.cerebras.ai", "api.x.ai", "openrouter.ai", "ai-gateway.vercel.sh", "api.z.ai", "opencode.ai",
      "router.huggingface.co", "api.fireworks.ai", "api.together.xyz", "api.kimi.com", "api.minimax.io", "api.moonshot.ai",
      "integrate.api.nvidia.com", "api.githubcopilot.com", "api.individual.githubcopilot.com",
    ],
    home: PI_ENV,
    key: AGENT_NAMED_KEY,
  },
  { id: "inception", ...PI_RUNTIME, nativeWebSearch: { mode: "none" }, isolation: { mounts: [] },
    credentialHosts: ["api.inceptionlabs.ai"], home: [...PI_ENV, "OWNBOT_PI_PROVIDER=inception"], key: "OWNBOT_PI_KEY" },
  { id: "deepseek", ...PI_RUNTIME, nativeWebSearch: { mode: "none" }, isolation: { mounts: [] },
    credentialHosts: ["api.deepseek.com"], home: [...PI_ENV, "OWNBOT_PI_PROVIDER=deepseek"], key: "OWNBOT_PI_KEY" },
  { id: "openrouter", ...PI_RUNTIME, nativeWebSearch: { mode: "none" }, isolation: { mounts: [] },
    credentialHosts: ["openrouter.ai"], home: [...PI_ENV, "OWNBOT_PI_PROVIDER=openrouter"], key: "OWNBOT_PI_KEY" },
  // Hermes Agent 0.23.2 (owner-approved 2026-11-21 though under 14 days old: it fixes GHSA-p22p-9ph6-gmrh;
  // every other input is older). No official Linux bundle exists: CPython from python-build-standalone,
  // the tagged source and the wheels its uv.lock pins (hermes-wheels.ts). Nous sign-in by device code.
  {
    id: "hermes", version: "0.23.2", entry: "bin/hermes", strip: 1, skipVersionCheck: true,
    nativeWebSearch: { mode: "provider-config" },
    isolation: { mounts: [] },
    catalog: acpCatalog("hermes"),
    artifacts: {
      x64: { url: "https://github.com/astral-sh/python-build-standalone/releases/download/20261026/cpython-3.14.10%2B20261026-x86_64-unknown-linux-gnu-install_only.tar.gz", sha256: "1b38024924eb7f4cf0cab45d7b871d1f1991354190fccd2625ac7529a43786e2" },
      arm64: { url: "https://github.com/astral-sh/python-build-standalone/releases/download/20261026/cpython-3.14.10%2B20261026-aarch64-unknown-linux-gnu-install_only.tar.gz", sha256: "dcc31ce7b9ddbbffac160da7fff0cc069054f43eca52382a7d0eebf94e985b88" },
    },
    python: {
      source: { url: "https://github.com/NousResearch/hermes-agent/archive/refs/tags/v0.23.2.tar.gz", sha256: "7e828086c549fc2d90c16795daf416a81a8180d8a52b5d4a29656f7a2ba8f827" },
      wheels: HERMES_WHEELS, module: "hermes_cli.main", check: ["acp", "--check"],
    },
    login: ["auth", "add", "nous", "--type", "oauth", "--no-browser"], loginFlow: "device",
    signedInFile: `${PROVIDER_HOME}/.hermes/auth.json`,
    credentialHosts: ["portal.nousresearch.com", "inference-api.nousresearch.com"],
    home: [`HERMES_HOME=${PROVIDER_HOME}/.hermes`, "HERMES_SKIP_NODE_BOOTSTRAP=1", "HERMES_DISABLE_LAZY_INSTALLS=1"],
  },
  // Muse is a standalone executable from Meta that speaks the Muse Session Protocol. The host
  // list supplies the sandbox egress allowlist for Muse sessions.
  {
    id: "muse", version: "1.4.4-R5419.1", entry: "muse", strip: 0, format: "binary", skipVersionCheck: true,
    nativeWebSearch: { mode: "server" },
    isolation: { mounts: [] },
    catalog: { protocol: "muse", args: ["serve", "--disable-shell", "--disable-write"] },
    artifacts: {
      x64: { url: "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.4.4-R5419.1&file=muse-x86-linux", sha256: "cfc9d068441ff46036ad6bbf30dd794043b25b7efb69648c92c022ccf65f7d19" },
      arm64: { url: "https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.4.4-R5419.1&file=muse-aarch64-linux", sha256: "bc1196793927baaf07535e9199d053ea3754b3bc658da1fec13d37f089cccd11" },
    },
    mspSignIn: true,
    credentialHosts: ["api.meta.ai", "auth.meta.com", "www.meta.ai", "meta.ai", "graph.meta.ai", "www.facebook.com", "graph.facebook.com"],
    home: ["MUSE_NO_AUTO_UPDATE=1"],
    key: "META_API_KEY",
  },
] satisfies ProviderReleaseDefinition[]).map(({ publicHosts = [], ...release }: ProviderReleaseDefinition) => {
  const search = release.nativeWebSearch;
  const hosts = search.mode === "config" ? [...publicHosts, ...search.hosts] : publicHosts;
  return {
    ...release, publicHosts: hosts, hosts: [...release.credentialHosts, ...hosts],
    home: search.mode === "config" ? [...release.home, ...search.env] : release.home,
  };
});

/** Include relay endpoints that differ from the CLI's direct endpoints. */
export function modelGatewayDeniedHosts(release: ProviderRelease): string[] {
  const upstreams = release.id === "copilot" ? [OPENAI_GATEWAY_ORIGIN]
    : release.id === "pi" ? Object.values(PI_GATEWAY_UPSTREAMS) : [];
  return [...new Set([...release.credentialHosts, ...upstreams.map((url) => new URL(url).hostname)])].sort();
}

export function providerReleases(id: string, releases: readonly ProviderRelease[] = PROVIDER_RELEASES): ProviderRelease[] {
  return releases.filter((release) => release.id === id).sort((a, b) => compareProviderVersions(b.version, a.version));
}

export function inspectProviderRelease(id: string, version?: string) {
  return providerReleases(id).find((release) => version === undefined || release.version === version);
}

export function supportsTeamLogin(release: ProviderRelease): boolean {
  const pinned = inspectProviderRelease(release.id, release.version);
  return release.teamKeyOnly === true && pinned?.teamKeyOnly === true && release.key !== undefined && release.key === pinned.key;
}

/**
 * This release can run in a model-gateway computer: a fresh gateway state home, with the real
 * credential kept on the host. Team-key releases and pinned owner-grant providers qualify,
 * including the Copilot and Antigravity pins with their API-key-only relay configuration.
 */
export function supportsModelGatewayComputer(release: ProviderRelease, owner = false): boolean {
  if (supportsTeamLogin(release)) return true;
  if (!OwnerGatewayProviderSchema.safeParse(release.id).success) return false;
  const pinned = inspectProviderRelease(release.id, release.version);
  if (pinned) return true;
  const template = owner && inspectProviderRelease(release.id);
  if (!template) return false;
  const launchShape = ({ entry, home, key, isolation, catalog, teamKeyOnly, nativeWebSearch, hosts, credentialHosts, publicHosts }: ProviderRelease) =>
    ({ entry, home, key, isolation, catalog, teamKeyOnly, nativeWebSearch, hosts, credentialHosts, publicHosts });
  return isDeepStrictEqual(launchShape(release), launchShape(template));
}

export function providerVolumeNames(deployment: string, release: ProviderRelease) {
  return {
    home: ownerProviderHomeName(deployment, release.id),
    runtime: `ownbot-${deployment}-provider-runtime-${release.id}-${release.version.replace("+", "_")}`,
  };
}

export function providerVolumeLabels(deployment: string, id: string, kind: "runtime" | "home") {
  return kind === "home" ? ownerProviderHomeLabels(deployment, id)
    : { "ownbot.deployment": deployment, "ownbot.provider": id, "ownbot.provider-volume": kind };
}
