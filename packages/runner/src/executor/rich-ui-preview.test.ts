import { expect, test } from "vitest";
import { HTML_RENDER_ARGUMENT_MAX_BYTES, HTML_RENDER_MAX_CHARS, readRichUiPreview } from "@ownbot/contracts";
import { createRichUiPreview, HTML_PREVIEW_MAX_CHARS, richUiPreviewFrame, richUiPreviewOutcome } from "./rich-ui-preview.ts";

function harness() {
  const frames: Parameters<typeof richUiPreviewFrame>[0][] = [];
  let time = 0;
  const preview = createRichUiPreview({ runId: crypto.randomUUID(), botName: "Scout", allowed: () => true,
    publish: (frame) => frames.push(frame), now: () => time });
  return { frames, preview, tick: () => { time += 100; } };
}

test("only a validation error with retries remaining keeps the visual preview available", () => {
  expect(richUiPreviewOutcome({ error: "invalid_arguments", content: '{"retriesLeft":1,"code":"invalid_arguments"}' })).toBe("retrying");
  expect(richUiPreviewOutcome({ error: "invalid_arguments", content: '{"code":"invalid_arguments","retriesLeft":0}' })).toBe("failed");
  expect(richUiPreviewOutcome({ error: "invalid_arguments", content: '{"code":"storage_unavailable","retriesLeft":1}' })).toBe("failed");
  expect(richUiPreviewOutcome({ error: "invalid_arguments", content: "Bad input" })).toBe("failed");
  expect(richUiPreviewOutcome({ error: "refused", content: "Approval declined" })).toBe("removed");
});

test("previews closed flow nodes and waits for a half-written node and edge", () => {
  const { frames, preview, tick } = harness();
  preview.ingest("flow", "ui_show", '{"template":"flow","data":{"title":"Routing","nodes":[{"id":"a","label":"Client"},{"id":"b","label":"Ser');
  tick();
  preview.ingest("flow", "ui_show", "v");
  expect(JSON.stringify(frames.at(-1))).toContain('"label":"Client"');
  expect(JSON.stringify(frames.at(-1))).not.toContain('"id":"b"');
  tick();
  preview.ingest("flow", "ui_show", 'er"}],"edges":[{"from":"a","to":"');
  expect(JSON.stringify(frames.at(-1))).toContain('"label":"Server"');
  expect(JSON.stringify(frames.at(-1))).toContain('"edges":[]');
  tick();
  preview.ingest("flow", "ui_show", 'b"}]},"summary":"The client calls the server."}');
  expect(JSON.stringify(frames.at(-1))).toContain('"from":"a","to":"b"');
  preview.close();
});

test.each(["html_render", "tool_call"])("streams safe HTML prefixes and keeps their surface ID through %s", (offered) => {
  const { frames, preview, tick } = harness();
  const wrapped = offered === "tool_call";
  const prefix = wrapped ? '{"id":"ownbot.html_render","arguments":' : "";
  const start = prefix + '{"title":"Plans","width":"wide","summary":"A comparison","html":"<h1>Plans</h1><p title=\\"> test';
  preview.ingest("call", offered, start);
  const surfaceId = frames[0]!.surfaceId;
  expect(frames[0]).toMatchObject({ status: "building", tool: "html_render",
    page: { title: "Plans", width: "wide", summary: "A comparison", html: "<h1>Plans</h1>" } });
  tick();
  preview.ingest("call", offered, " attribute still open");
  expect(frames).toHaveLength(1);

  tick();
  preview.ingest("call", offered, '\\">Price &am');
  expect(frames.at(-1)).toMatchObject({ surfaceId, page: { html: '<h1>Plans</h1><p title="> test attribute still open">Price ' } });
  tick();
  preview.ingest("call", offered, 'p; \\uD83D');
  expect(frames.at(-1)).toMatchObject({ page: { html: expect.stringMatching(/Price &amp; $/) } });
  tick();
  preview.ingest("call", offered, "\\uDE");
  expect(frames).toHaveLength(3);
  tick();
  preview.ingest("call", offered, '80</p>"}' + (wrapped ? "}" : ""));
  const html = '<h1>Plans</h1><p title="> test attribute still open">Price &amp; 🚀</p>';
  expect(frames.at(-1)).toMatchObject({ surfaceId, page: { html } });
  const input = { title: "Plans", width: "wide", summary: "A comparison", html };
  expect(preview.claim(offered, "html_render", wrapped ? { id: "ownbot.html_render", arguments: input } : input, true)).toBe(surfaceId);
  expect(readRichUiPreview(richUiPreviewFrame(frames.at(-1)!))).toEqual(frames.at(-1));
  preview.finish(surfaceId, "removed");
  preview.close();
});

test("replacement arguments discard the placeholder without opening a page", () => {
  const { frames, preview, tick } = harness();
  const input = { replace: { surfaceId: crypto.randomUUID(), expectedRevision: 1 }, html: "<p>Replacement</p>" };
  preview.ingest("call", "html_render", "{");
  tick();
  preview.ingest("call", "html_render", JSON.stringify(input).slice(1));
  expect(frames.map(({ status }) => status)).toEqual(["building", "removed"]);
  expect(frames.some((frame) => "page" in frame)).toBe(false);
  expect(preview.claim("html_render", "html_render", input, true)).toBeUndefined();
  preview.close();
});

test.each([HTML_RENDER_MAX_CHARS + 1, HTML_RENDER_ARGUMENT_MAX_BYTES])("discards oversized HTML preview arguments (%d characters)", (size) => {
  const { frames, preview, tick } = harness();
  preview.ingest("call", "html_render", '{"html":"<p>Start</p>');
  tick();
  preview.ingest("call", "html_render", "x".repeat(size));
  expect(frames.at(-1)).toEqual({ surfaceId: frames[0]!.surfaceId, runId: frames[0]!.runId, status: "removed" });
  preview.close();
});

test("discards page content containing a credential before publishing it", () => {
  const { frames, preview, tick } = harness();
  preview.ingest("call", "html_render", '{"html":"<p>Public</p>');
  tick();
  preview.ingest("call", "html_render", " ".repeat(2100) + "<script>const apiKey = 'fixture-value';</script>");
  expect(frames.map(({ status }) => status)).toEqual(["building", "removed"]);
  preview.close();
});

test("a live page stops growing at the preview size while the call keeps streaming", () => {
  const { frames, preview, tick } = harness();
  const block = "<p>" + "界".repeat(993) + "</p>";
  preview.ingest("call", "html_render", '{"html":"' + block);
  for (let index = 0; index * block.length < HTML_PREVIEW_MAX_CHARS + 2 * block.length; index++) {
    tick();
    preview.ingest("call", "html_render", block);
  }
  const pages = frames.flatMap((frame) => frame.status === "building" && frame.page ? [frame.page.html] : []);
  expect(pages.at(-1)!.length).toBeLessThanOrEqual(HTML_PREVIEW_MAX_CHARS);
  expect(pages.at(-1)!.length).toBeGreaterThan(HTML_PREVIEW_MAX_CHARS - block.length);
  expect(pages.at(-1)!.endsWith("</p>")).toBe(true);
  const count = pages.length;
  tick();
  preview.ingest("call", "html_render", block);
  expect(frames.flatMap((frame) => frame.status === "building" && frame.page ? [frame] : [])).toHaveLength(count);
  preview.close();
});

test("a live page leaves out scripts, finished or still streaming", () => {
  const { frames, preview, tick } = harness();
  preview.ingest("call", "html_render", '{"html":"<p>One</p><script>run()</script><p>Two</p><SCRIPT type=\\"module\\">load(');
  expect(frames.at(-1)).toMatchObject({ page: { html: "<p>One</p><p>Two</p>" } });
  tick();
  preview.ingest("call", "html_render", ')</script ><p>Three</p>');
  expect(frames.at(-1)).toMatchObject({ page: { html: "<p>One</p><p>Two</p><p>Three</p>" } });
  expect(JSON.stringify(frames)).not.toMatch(/run\(|load\(/);
  preview.close();
});

test("starts from the first valid block and patches that block by its original ID", () => {
  const { frames, preview, tick } = harness();
  preview.ingest("flow", "ui_show", '{"components":[{"id":"root","component":"Column","children":["diagram"]},' +
    '{"id":"diagram","component":"Flow","data":{"title":"Routing","edges":[{"from":"a","to":"b"}],"nodes":[{"id":"a","label":"Client"},');
  expect(JSON.stringify(frames.at(-1))).toContain('"id":"diagram"');
  expect(JSON.stringify(frames.at(-1))).toContain('"edges":[]');
  const surfaceId = frames.at(-1)!.surfaceId;
  tick();
  preview.ingest("flow", "ui_show", '{"id":"b","label":"Server"}]}}],"data":{},"summary":"Request routing."}');
  expect(frames.at(-1)?.surfaceId).toBe(surfaceId);
  expect(JSON.stringify(frames.at(-1))).toContain('"id":"diagram"');
  expect(JSON.stringify(frames.at(-1))).toContain('"from":"a","to":"b"');
  preview.close();
});

test("previews completed gallery captions without publishing unverified image references", () => {
  const { frames, preview, tick } = harness();
  const artifactId = crypto.randomUUID();
  preview.ingest("gallery", "ui_show", '{"components":[{"id":"root","component":"ImageGallery","data":{"title":"Trail","items":[' +
    JSON.stringify({ artifactId, alt: "Bridge", caption: "First stop" }) + ',{"alt":"Unfinished');
  expect(JSON.stringify(frames.at(-1))).toContain("First stop");
  expect(JSON.stringify(frames.at(-1))).not.toContain(artifactId);
  expect(JSON.stringify(frames.at(-1))).not.toContain("Unfinished");
  tick();
  preview.ingest("gallery", "ui_show", ' lake","caption":"Second stop","artifactId":"' + crypto.randomUUID() + '"}]}}],"data":{},"summary":"Two stops."}');
  expect(JSON.stringify(frames.at(-1))).toContain("Second stop");
  preview.close();
});

test("a complete tool start opens a sized skeleton and reuses its identity at execution", () => {
  const { frames, preview } = harness();
  const input = { title: "Calculator", summary: "Estimate the total.", width: "wide", html: "<p>Calculator</p>" };
  preview.ingest("codex-item", "html_render", JSON.stringify(input), true);
  expect(frames).toHaveLength(1);
  expect(frames[0]).toMatchObject({ status: "building", title: input.title, width: input.width });
  expect(frames[0]).not.toHaveProperty("page");
  const surfaceId = preview.claim("html_render", "html_render", input, true);
  expect(surfaceId).toBe(frames[0]!.surfaceId);
  preview.finish(surfaceId!, "failed");
  expect(frames.at(-1)).toMatchObject({ status: "failed", surfaceId, title: input.title, summary: input.summary });
  preview.close();
});

test("leaves the fallback when the run finishes without retrying invalid streamed arguments", () => {
  const { frames, preview } = harness();
  const input = { template: "flow", data: { title: "Routing", nodes: [], edges: [] }, summary: "Request routing." };
  preview.ingest("call", "ui_show", JSON.stringify(input));
  const surfaceId = preview.claim("ui_show", "ui_show", input, true)!;
  preview.finish(surfaceId, "retrying");
  preview.close(true);
  expect(frames.at(-1)).toMatchObject({ status: "failed", surfaceId, title: "Routing", summary: input.summary });
});
