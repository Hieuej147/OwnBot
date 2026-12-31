import type { A2uiRenderNode } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import type { A2uiMediaResolution } from "@ownbot/contracts";
import { ArtifactPlayer } from "./artifact-player";
import { Media, MediaPlaceholder } from "./a2ui-blocks";
import { A2uiNode } from "./a2ui-nodes";
import { WebLink } from "./primitives";
import { VideoPlayer } from "./video-player";

const media = vi.hoisted(() => ({ resolutions: [] as A2uiMediaResolution[], preview: false }));
vi.mock("./visual-scope", () => ({ useVisualMedia: () => media, useVisualScope: () => ({}) }));
vi.mock("./artifact-player", () => ({ ArtifactPlayer: () => null }));
vi.mock("react-native", () => ({ Image: "Image", Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", View: "View", Modal: "Modal", useWindowDimensions: () => ({ width: 400, height: 800 }) }));
vi.mock("../shared/icon", () => ({ Icon: () => null }));
vi.mock("./a2ui-blocks", () => ({ Media: () => null, MediaPlaceholder: () => null, CatalogBlock: () => null }));
vi.mock("./a2ui-form", () => ({}));
vi.mock("./a2ui-controls", () => ({}));
vi.mock("../../lib/appearance/theme", () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock("../shared/button", () => ({ Button: () => null }));
const drafts = vi.hoisted(() => vi.fn());
vi.mock("./html-view", () => ({ useDraftReply: () => drafts }));
vi.mock("./primitives", () => ({ WebLink: () => null }));
vi.mock("./video-player", () => ({ VideoPlayer: () => null }));

const webUrl = "https://example.test/chat";
function render(component: A2uiRenderNode["component"]) {
  return A2uiNode({ node: { component, children: [] }, webUrl });
}

test("shows an event's date and progress in Steps", () => {
  const view = render({ id: "timeline", component: "Steps", items: [{ label: "Pilot", time: "June 4", status: "current" }] });
  expect(JSON.stringify(view?.props.children)).toContain("June 4");
  expect(JSON.stringify(view?.props.children)).toContain("Current");
});

test("routes an image through the artifact-only media renderer", () => {
  const url = "https://media.example/chart.png";
  expect(render({ id: "image", component: "Image", alt: "Sales chart", url })).toMatchObject({
    type: Media, props: { image: { url, alt: "Sales chart" } },
  });
});

test.each(["https://www.youtube.com/watch?v=example", "https://media.example/clip.mp4"])("shows an unresolved video with its source link", (url) => {
  const block = render({ id: "video", component: "Video", url })!;
  const [fallback, source] = block.type(block.props).props.children;
  expect(fallback).toMatchObject({ type: MediaPlaceholder, props: { title: "Video" } });
  expect(source).toMatchObject({ type: WebLink, props: { label: "Source", url } });
});

test("passes a proxied video to the player by artifact ID", () => {
  const url = "https://media.example/clip.mp4";
  const artifactId = crypto.randomUUID();
  media.resolutions = [{ url, kind: "video", artifactId }];
  try {
    const block = render({ id: "video", component: "Video", url })!;
    const [player, source] = block.type(block.props).props.children;
    expect(player).toMatchObject({ type: ArtifactPlayer, props: { id: artifactId, kind: "video" } });
    expect(source).toMatchObject({ type: WebLink, props: { url } });
  } finally { media.resolutions = []; }
});

test.each([
  ["https://www.youtube.com/watch?v=aqz-KE-bpKQ", "https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ"],
  ["https://vimeo.com/12345", "https://player.vimeo.com/video/12345?dnt=1"],
])("plays a %s video in its privacy-enhanced player", (url, embed) => {
  const block = render({ id: "video", component: "Video", url })!;
  expect(block.type(block.props)).toMatchObject({ type: VideoPlayer, props: { embed, url } });
});

test("follow-up chips place their reply in the composer", () => {
  const block = render({ id: "next", component: "FollowUpChips", items: [
    { label: "Compare prices", reply: "How do the prices compare?" },
  ] })!;
  const rendered = block.type(block.props);
  const chip = rendered.props.children[0];
  expect(chip.props.accessibilityRole).toBe("button");
  chip.props.onPress();
  expect(drafts).toHaveBeenCalledExactlyOnceWith("How do the prices compare?");
});
