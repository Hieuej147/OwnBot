// How a provider CLI's sign-in output becomes the typed challenge the UI may show. The Docker
// supervisor and the Kubernetes sign-in pod read the same output, so they share these rules.
import type { z } from "zod";
import type { ProviderId } from "./providers.ts";
import type { ProviderLoginSchema } from "./provider-settings.ts";

export type ProviderLoginChallenge = z.infer<typeof ProviderLoginSchema>;

/** What the prompt rules need to know about a pinned provider release. */
export interface LoginPromptRelease {
  id: ProviderId;
  /** All hosts of the provider's sign-in; a page elsewhere is never shown. */
  hosts: readonly string[];
  loginFlow?: "device" | "link" | "paste";
  /** Present for an ACP sign-in (any value). */
  acpSignIn?: unknown;
  mspSignIn?: true;
}

const LoginOrigins: Partial<Record<ProviderId, ReadonlySet<string>>> = {
  claude: new Set(["https://claude.ai", "https://claude.com", "https://platform.claude.com", "https://console.anthropic.com"]),
  codex: new Set(["https://auth.openai.com"]),
};
const AUTHORIZE_FIELDS = new Set(["code", "client_id", "response_type", "redirect_uri", "scope", "code_challenge", "code_challenge_method", "state"]);
const CLAUDE_SHORT_AUTHORIZE_ORIGINS = new Set(["https://claude.ai", "https://claude.com"]);

/** A host the provider's computer may reach, or a subdomain of one. */
const ofProvider = (release: LoginPromptRelease, host: string) => release.hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
const CODE = "[A-Za-z0-9]{3,12}(?:-[A-Za-z0-9]{3,12})*";
const DEVICE_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/;
const URLS = /https:\/\/[^\s<>"'\x00-\x1f]+/g;

/** Terminal output as text: colours and cursor moves removed, a hyperlink as its visible text, CR as a line break. */
export function terminalText(output: string): string {
  return output
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, " ")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n");
}

/** An https page on one of the provider's hosts, without credentials, a port or a fragment. */
function providerPage(release: LoginPromptRelease, candidate: string): string | undefined {
  const url = URL.parse(candidate);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash || url.port || !ofProvider(release, url.hostname)) return undefined;
  return url.href;
}

/** Kimi's `login --json` event: {"type":"verification_url","data":{"verification_url":…,"user_code":…}}. */
function deviceEvent(release: LoginPromptRelease, lines: readonly string[]): ProviderLoginChallenge | undefined {
  for (const line of lines) {
    if (!line.trimStart().startsWith("{")) continue;
    let event: unknown;
    try { event = JSON.parse(line); } catch { continue; }
    const data = (event as { type?: unknown; data?: { verification_url?: unknown; user_code?: unknown } } | null);
    if (data?.type !== "verification_url") continue;
    const url = typeof data.data?.verification_url === "string" ? providerPage(release, data.data.verification_url) : undefined;
    const code = data.data?.user_code;
    if (url && typeof code === "string" && new RegExp(`^${CODE}$`).test(code)) return { kind: "device", url, code };
  }
  return undefined;
}

/**
 * The code a device sign-in asks the user to confirm: the line after "Confirm this code" (Grok), an
 * "enter (this) code: CODE" line (Cline, Hermes), OwnBot's own "Device code: CODE" line, else a
 * dashed code anywhere (Codex, GitHub Copilot).
 */
function deviceCode(lines: readonly string[], text: string): string | undefined {
  const confirm = lines.findIndex((line) => /confirm this code/i.test(line));
  const afterConfirm = confirm < 0 ? undefined : lines.slice(confirm + 1).map((line) => line.trim()).find(Boolean);
  if (afterConfirm && new RegExp(`^${CODE}$`).test(afterConfirm)) return afterConfirm;
  return text.match(new RegExp(`^Device code: (${CODE})$`, "m"))?.[1]
    ?? text.match(new RegExp(`enter (?:this )?code(?:[^:\n]*:)?[ \t]*(${CODE})[ \t]*$`, "im"))?.[1]
    ?? text.match(DEVICE_CODE)?.[0];
}

/**
 * The sign-in of a CLI without a rule of its own, from its complete output lines.
 * The page is on one of the provider's hosts (the one after "Open:" first: Hermes prints its portal
 * before the device page). A device sign-in waits for its code; CLI paste flows and ACP sign-ins
 * accept a code or callback URL from the browser.
 */
function genericLoginPrompt(release: LoginPromptRelease, text: string): ProviderLoginChallenge | undefined {
  const lines = text.split("\n");
  const device = release.loginFlow === "device" || release.mspSignIn;
  if (device) {
    const event = deviceEvent(release, lines);
    if (event) return event;
  }
  const opened = text.match(/\bopen:[ \t]*(https:\/\/[^\s<>"']+)/i)?.[1];
  const url = [...(opened ? [opened] : []), ...[...text.matchAll(URLS)].map(([match]) => match)]
    .map((candidate) => providerPage(release, candidate)).find(Boolean);
  if (!url) return undefined;
  if (release.acpSignIn || release.loginFlow === "paste") return { kind: "url", url, acceptsCode: true };
  if (release.loginFlow === "link") return { kind: "url", url, acceptsCode: false };
  const code = deviceCode(lines, text);
  if (code) return { kind: "device", url, code };
  return device ? undefined : { kind: "url", url, acceptsCode: false };
}

export function loginPrompt(release: LoginPromptRelease, text: string): ProviderLoginChallenge | undefined {
  const origins = LoginOrigins[release.id];
  if (!origins) return genericLoginPrompt(release, text);
  for (const match of text.matchAll(/https:\/\/[^\s<>"'\x1b\x00-\x1f]+/g)) {
    const url = URL.parse(match[0]);
    if (!url || url.username || url.password || !origins.has(url.origin)) continue;
    if (release.id === "codex") {
      const code = text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/)?.[0];
      if (url.pathname === "/codex/device" && !url.search && !url.hash && code) return { kind: "device", url: url.href, code };
      continue;
    }
    // Check the printed URL before normalization can remove a default port or an empty fragment.
    const authorize = /^https:\/\/[A-Za-z.]+\/(?:cai\/)?oauth\/authorize\?([^#]+)$/.exec(match[0]);
    if (!authorize) continue;
    const query = authorize[1]!;
    const short = CLAUDE_SHORT_AUTHORIZE_ORIGINS.has(url.origin) && /^[A-Za-z0-9_-]{8,256}$/.test(query);
    const fields = query.split("&").every((field) => field.includes("="))
      && [...url.searchParams].every(([key, value]) => AUTHORIZE_FIELDS.has(key) && (key !== "code" || value === "true"));
    if (short || fields) {
      return { kind: "url", url: url.href, acceptsCode: true };
    }
  }
}

const publicChallengeFields = new Set([
  "access_type", "audience", "challenge", "client_id", "code_challenge", "code_challenge_method",
  "mode", "nonce", "prompt", "redirectTarget", "redirect_uri", "response_mode", "response_type",
  "scope", "state", "uuid",
]);

/** The challenge of a member's own sign-in: only public OAuth fields may reach the member's browser. */
export function personalLoginPrompt(release: LoginPromptRelease, output: string): ProviderLoginChallenge | undefined {
  const challenge = loginPrompt(release, output);
  if (!challenge || challenge.url.length > 2048) return undefined;
  // Claude and Codex have stricter provider-specific parsing in loginPrompt.
  if (release.id === "claude" || release.id === "codex") return challenge;
  const { searchParams } = new URL(challenge.url);
  if ([...searchParams].every(([name, value]) => publicChallengeFields.has(name) ||
      (challenge.kind === "device" && (name === "code" || name === "user_code") &&
        /^[A-Za-z0-9-]{3,32}$/.test(value)))) return challenge;
}
