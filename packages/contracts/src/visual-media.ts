import { z } from "zod";

const MiB = 1024 ** 2;
export const VISUAL_MEDIA_LIMITS = {
  image: 10 * MiB, video: 50 * MiB, audio: 25 * MiB, model: 50 * MiB,
  runBytes: 100 * MiB, runUrls: 12, timeoutMs: 15_000, redirects: 3,
} as const;
export const VISUAL_MEDIA_OPERATION_PREFIX = "visual-media:";
export const VisualMediaKindSchema = z.enum(["image", "video", "audio", "model"]);
export type VisualMediaKind = z.infer<typeof VisualMediaKindSchema>;

/** Validate the initial URL and every redirect independently of the network route. */
export function visualMediaUrl(raw: string): URL | undefined {
  if (raw.length > 2048 || !/^https:\/\//i.test(raw) || /[\s\\\p{Cc}\p{Surrogate}]/u.test(raw) ||
    raw.slice(raw.indexOf("//") + 2).split(/[/?#]/, 1)[0]?.includes("@")) return;
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if (url.protocol !== "https:" || url.username || url.password) return;
  url.hash = "";
  return url.href.length <= 2048 ? url : undefined;
}
