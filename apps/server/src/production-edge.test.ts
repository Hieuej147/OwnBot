import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

const composeDir = new URL("../../../infra/compose/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, composeDir), "utf8");
const caddyfile = read("Caddyfile");

test("the production app routes the screen relay with the default edge config", () => {
  // The screen relay goes to API port 4301 through the upstream snippet; the default edge is loopback.
  expect(caddyfile).toMatch(/handle \/screen\/\*\s*\{\s*reverse_proxy\s*\{\s*import api_upstream 4301\s*\}/);
  expect(caddyfile).toContain("import Caddyfile.upstream.{$OWNBOT_EDGE_UPSTREAM:loopback}");
  expect(read("Caddyfile.upstream.loopback")).toMatch(/\(api_upstream\)\s*\{\s*to 127\.0\.0\.1:\{args\[0\]\}\s*\}/);
  expect(read("docker-compose.computers.yml")).toContain("SANDBOX_SCREEN_ORIGIN: https://${OWNBOT_HOST:?Set OWNBOT_HOST}");
  expect(read("docker-compose.computers.yml")).not.toMatch(/OWNBOT_SCREEN_HOST|^  caddy:/m);
  expect(read("Dockerfile")).not.toContain("Caddyfile.screen");
  expect(existsSync(new URL("Caddyfile.screen", composeDir))).toBe(false);
});

test("Caddy applies CSP to the SPA and permits same-origin framing", () => {
  expect(caddyfile).toMatch(/^\s*X-Frame-Options SAMEORIGIN$/m);
  const fallback = caddyfile.match(/^\thandle \{([\s\S]*?)^\t\}/m)?.[1];
  expect(fallback).toContain("try_files {path} /index.html");
  expect(fallback).toContain("frame-ancestors 'self'");
  expect(fallback).toContain("script-src 'self'");
  expect(fallback).toContain("frame-src 'self'");
  // A2UI Video plays YouTube and Vimeo links through their privacy-enhanced players, the origins in client-core VIDEO_EMBED_ORIGINS.
  expect(fallback).toMatch(/frame-src [^;]*https:\/\/www\.youtube-nocookie\.com https:\/\/player\.vimeo\.com;/);
  expect(caddyfile.match(/handle \/screen\/\* \{[^}]+\}/)?.[0]).not.toContain("Content-Security-Policy");
  expect(caddyfile).toMatch(/handle \/html-page-viewer\.html \{\s*header Content-Security-Policy "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; frame-ancestors https:\/\/\{\$OWNBOT_HOST\}"/);
  const index = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
  expect(index).toContain('<script src="/theme-init.js"></script>');
  expect(index).not.toMatch(/<script\s*>/);
});

test("Caddy access logs remove sensitive headers and redact capabilities and query strings", () => {
  expect(caddyfile).toContain("format filter {");
  for (const header of ["Authorization", "Cookie", "Referer"]) {
    expect(caddyfile).toContain(`request>headers>${header} delete`);
  }
  for (const header of ["Set-Cookie", "Location"]) expect(caddyfile).toContain(`resp_headers>${header} delete`);
  const [, pattern, replacement] = /request>uri regexp "([^"]+)" "([^"]+)"/.exec(caddyfile) ?? [];
  expect(pattern).toBeDefined();
  const filter = new RegExp(pattern!, "g");
  const redact = (uri: string) => uri.replace(filter, (...args: string[]) =>
    replacement!.replace(/\$\{(\d+)\}/g, (_, group: string) => args[Number(group)] ?? ""));
  expect(redact("/screen/test-capability.signature/websockify?view_only=true")).toBe("/screen/REDACTED/websockify?REDACTED");
  expect(redact("/api/auth/callback/google?code=private-code&state=private-state")).toBe("/api/auth/callback/google?REDACTED");
});

test("the app links a favicon served from the same-origin web build", () => {
  const web = new URL("../../web/", import.meta.url);
  const index = readFileSync(new URL("index.html", web), "utf8");
  expect(index).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />');
  const icon = readFileSync(new URL("public/favicon.svg", web), "utf8");
  expect(icon).toMatch(/^<svg\b/);
  expect(read("Dockerfile")).toContain("COPY --from=web-build /app/apps/web/dist/ /srv/");
  const fallback = caddyfile.match(/^\thandle \{([\s\S]*?)^\t\}/m)?.[1];
  expect(fallback).toContain("img-src 'self'");
  expect(fallback).toContain("root * /srv");
  expect(fallback).toContain("try_files {path} /index.html");
  expect(fallback).toContain("file_server");
});
