import { expect, test } from "vitest";
import { drawPagePreview, previewShell, pageShell, readShellMessage, tellPage } from "./page-shell";

const keys = { token: "token-1", media: "media-1", bridge: "bridge-1" };
const build = (html: string, remoteFiles = false) => pageShell({ html, remoteFiles, scheme: "dark", themeCss: ":root{}", media: undefined, withCustom: false, keys });

test("page text cannot end the shell's script or read its message token", () => {
  const shell = build("</script><script>steal()</script>");
  expect(shell.match(/<\/script>/g)).toHaveLength(1);
  const page = shell.slice(shell.indexOf("frame.srcdoc"));
  expect(page).not.toContain(keys.token);
  expect(tellPage("</script>")).not.toContain("</script>");
});

test("the frame has a null origin and HTTPS network features follow the bot setting", () => {
  const shell = build("<p>Hello</p>");
  expect(shell).toContain('frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox")');
  const policy = /Content-Security-Policy" content="([^"]+)"/.exec(shell)![1]!;
  for (const rule of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "form-action 'none'"]) expect(policy).toContain(rule);
  expect(policy).not.toContain("https:");
  const remote = /Content-Security-Policy" content="([^"]+)"/.exec(build("", true))![1]!;
  for (const rule of ["img-src data: blob: https:", "connect-src https:", "frame-src https:", "form-action https:"]) expect(remote).toContain(rule);
});

test("accepts only messages that carry the shell's token", () => {
  const send = (message: unknown, token = keys.token) => readShellMessage(JSON.stringify({ token, message }), keys.token);
  expect(send({ type: "height", height: 99_999 })).toEqual({ type: "height", height: 2000 });
  expect(send({ type: "link", url: "https://example.com/" })).toEqual({ type: "link", url: "https://example.com/" });
  expect(send({ type: "value", json: "1" })).toEqual({ type: "value", json: "1" });
  expect(send({ type: "link", url: "javascript:alert(1)" })).toBeUndefined();
  expect(send({ type: "suggest-reply", text: "Yes" }, "guess")).toBeUndefined();
  expect(readShellMessage(JSON.stringify({ type: "link", url: "https://example.com/" }), keys.token)).toBeUndefined();
  expect(readShellMessage("not json", keys.token)).toBeUndefined();
});

test("the shell takes the app's color scheme so its page frame gets no opaque backdrop", () => {
  const shell = build("<p>Page</p>");
  expect(shell).toContain(":root{color-scheme:dark}");
  expect(shell).not.toContain("light dark");
});

test("updates a static sandboxed preview without installing the page bridge", () => {
  expect(previewShell.html).toContain('<iframe sandbox=""');
  expect(previewShell.html).not.toContain("ReactNativeWebView");
  const update = drawPagePreview("<h1>Draft chart</h1>", false, ":root{}");
  expect(update).toContain("Draft chart");
  expect(update).toContain("connect-src 'none'");
  expect(update).not.toContain("suggestReply");
  expect(update).not.toContain("allow-scripts");
});
