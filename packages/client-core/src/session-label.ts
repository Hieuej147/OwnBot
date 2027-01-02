import type { HostSession } from "@ownbot/contracts";

// Order matters: Edge and Opera also name Chrome, and Chrome also names Safari.
const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"], [/\bOPR\//, "Opera"], [/\bSamsungBrowser\//, "Samsung Internet"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"], [/\b(?:Chrome|CriOS)\//, "Chrome"], [/\bVersion\/[\d.]+.*\bSafari\//, "Safari"],
];
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/\bAndroid\b/, "Android"], [/\biPhone\b/, "iPhone"], [/\biPad\b/, "iPad"], [/\bWindows\b/, "Windows"],
  [/\bMac OS X\b/, "macOS"], [/\bCrOS\b/, "ChromeOS"], [/\bLinux\b/, "Linux"],
];
const SHORT_NAME = 48;

const match = (userAgent: string, rules: typeof BROWSERS) => rules.find(([pattern]) => pattern.test(userAgent))?.[1];

/** A short name for a signed-in browser or device key, such as "Chrome on Linux" instead of the raw user agent. */
export function sessionLabel(session: Pick<HostSession, "kind" | "name">): string {
  if (session.kind === "device") return session.name ?? "Device";
  const userAgent = session.name?.trim();
  if (!userAgent) return "Browser session";
  const browser = match(userAgent, BROWSERS);
  const system = match(userAgent, SYSTEMS);
  if (browser) return system ? `${browser} on ${system}` : browser;
  return userAgent.length <= SHORT_NAME ? userAgent : "Browser session";
}
