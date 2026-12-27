import type { A2uiRenderNode } from "@ownbot/contracts";
import { expect, test, vi } from "vitest";
import { A2uiNode } from "./a2ui-nodes";
import { WebLink } from "./primitives";
import { VideoPlayer } from "./video-player";

const state = vi.hoisted(() => ({ failed: false }));
vi.mock("react", async (load) => ({
  ...await load<typeof import("react")>(),
  useState: () => [state.failed, (failed: boolean) => { state.failed = failed; }],
}));
vi.mock("react-native", () => ({ Image: "Image", Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", View: "View" }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "9.9.9" } } }));
vi.mock("../shared/icon", () => ({ Icon: () => null }));
vi.mock("./a2ui-blocks", () => ({ ArtifactImage: () => null, CatalogBlock: () => null }));
vi.mock("./a2ui-form", () => ({}));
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

test.each(["https", "http"])("renders a linked %s image and offers its link if loading fails", (scheme) => {
  state.failed = false;
  const url = `${scheme}://example.test/chart.png`;
  const view = render({ id: "image", component: "Image", alt: "Sales chart", url });
  const linkedImage = view!.type;
  const image = linkedImage(view!.props);
  expect(image.type).toBe("Image");
  // Image hosts such as Wikimedia refuse the HTTP client's default user agent.
  expect(image.props).toMatchObject({ source: { uri: url, headers: { "User-Agent": "OwnBot/9.9.9" } }, accessibilityLabel: "Sales chart", resizeMode: "contain" });
  image.props.onError();
  expect(linkedImage(view!.props)).toMatchObject({ type: WebLink, props: { label: "Sales chart", url } });
});

test("ignores non-HTTP image sources", () => {
  expect(render({ id: "image", component: "Image", alt: "Local chart", url: "file:///chart.png" })).toBeNull();
});

test.each(["https://www.youtube.com/watch?v=example", "https://example.test/clip.mp4"])("keeps a video no player can frame as a link to %s", (url) => {
  expect(render({ id: "video", component: "Video", url })?.props.children[1]).toMatchObject({
    type: WebLink, props: { label: "Open video", url },
  });
});

test.each([
  ["https://www.youtube.com/watch?v=aqz-KE-bpKQ", "https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ"],
  ["https://vimeo.com/12345", "https://player.vimeo.com/video/12345?dnt=1"],
])("plays a %s video in its privacy-enhanced player", (url, embed) => {
  expect(render({ id: "video", component: "Video", url })).toMatchObject({ type: VideoPlayer, props: { embed, url } });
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
