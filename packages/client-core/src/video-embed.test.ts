import { expect, test } from "vitest";
import { videoEmbedUrl } from "./video-embed.ts";

test.each([
  ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"],
  ["https://youtu.be/dQw4w9WgXcQ?t=90", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=90"],
  ["https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s&list=PL1", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=90"],
  ["https://www.youtube.com/shorts/dQw4w9WgXcQ", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"],
  ["https://www.youtube.com/embed/dQw4w9WgXcQ?start=5", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=5"],
  ["https://www.youtube.com/live/dQw4w9WgXcQ", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"],
  ["https://vimeo.com/76979871", "https://player.vimeo.com/video/76979871?dnt=1"],
  ["https://vimeo.com/76979871/8272103f6e#t=1m5s", "https://player.vimeo.com/video/76979871?h=8272103f6e&dnt=1#t=65s"],
  ["https://player.vimeo.com/video/76979871?h=8272103f6e", "https://player.vimeo.com/video/76979871?h=8272103f6e&dnt=1"],
])("%s plays through the privacy-enhanced player", (link, embed) => {
  expect(videoEmbedUrl(link)).toBe(embed);
});

test.each([
  "https://example.test/clip.mp4",
  "https://www.youtube.com/watch?v=short",
  "https://www.youtube.com/channel/UC123",
  "https://www.youtube.com.evil.test/watch?v=dQw4w9WgXcQ",
  "https://vimeo.com/channels/staffpicks",
  "javascript:alert(1)",
  "not a url",
])("%s is not an embeddable video", (link) => {
  expect(videoEmbedUrl(link)).toBeUndefined();
});
