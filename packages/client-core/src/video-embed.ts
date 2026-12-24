/** Players a client may frame. Production CSP lists the same origins in frame-src. */
export const VIDEO_EMBED_ORIGINS = ["https://www.youtube-nocookie.com", "https://player.vimeo.com"] as const;

const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com", "www.youtube-nocookie.com"]);
const YOUTUBE_ID = /^[\w-]{11}$/;
const VIMEO_ID = /^\d{1,12}$/;
const VIMEO_HASH = /^[\da-f]{6,20}$/i;

/**
 * A YouTube or Vimeo page link as its privacy-enhanced player URL, keeping a start time.
 * Anything else returns undefined, and clients play it as a media file or show it as a link.
 */
export function videoEmbedUrl(link: string): string | undefined {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.split("/").filter(Boolean);

  if (YOUTUBE_HOSTS.has(host) || host === "youtu.be") {
    const id = host === "youtu.be" ? path[0]
      : path[0] === "watch" ? url.searchParams.get("v") ?? undefined
      : ["embed", "shorts", "live", "v"].includes(path[0] ?? "") ? path[1] : undefined;
    if (!id || !YOUTUBE_ID.test(id)) return undefined;
    const embed = new URL(`${VIDEO_EMBED_ORIGINS[0]}/embed/${id}`);
    const start = seconds(url.searchParams.get("t") ?? url.searchParams.get("start"));
    if (start) embed.searchParams.set("start", String(start));
    return embed.href;
  }

  if (host === "vimeo.com" || host === "www.vimeo.com" || host === "player.vimeo.com") {
    const [id, hash] = host === "player.vimeo.com"
      ? path[0] === "video" ? [path[1], url.searchParams.get("h")] : []
      : [path[0], path[1]];
    if (!id || !VIMEO_ID.test(id)) return undefined;
    const embed = new URL(`${VIDEO_EMBED_ORIGINS[1]}/video/${id}`);
    if (hash && VIMEO_HASH.test(hash)) embed.searchParams.set("h", hash);
    // Do Not Track: Vimeo then sets no cookies and records no session data.
    embed.searchParams.set("dnt", "1");
    const start = seconds(url.hash.match(/^#t=(.+)$/)?.[1] ?? url.searchParams.get("t"));
    return start ? `${embed.href}#t=${start}s` : embed.href;
  }
  return undefined;
}

/** "90", "90s" or "1h2m3s" as whole seconds. */
function seconds(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  if (/^\d+s?$/.test(value)) return Number.parseInt(value, 10) || undefined;
  const parts = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!parts) return undefined;
  const total = Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0);
  return total || undefined;
}
