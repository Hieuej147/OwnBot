import { lookup } from "node:dns";
import type { IncomingMessage } from "node:http";
import { Agent, get, type RequestOptions } from "node:https";
import { classifyAddress, hostAddress } from "../../../packages/contracts/src/network-address.node.ts";
import { VISUAL_MEDIA_LIMITS, visualMediaUrl } from "../../../packages/contracts/src/visual-media.ts";
import { SANDBOX_EGRESS_PROXY_URL } from "../../../packages/contracts/src/sandbox.ts";
import { WorkspaceError } from "./workspace.ts";

const redirects = new Set([301, 302, 303, 307, 308]);
// A generic client name: some hosts (Wikimedia) refuse requests without a User-Agent.
export const VISUAL_MEDIA_HEADERS = { "accept-encoding": "identity", "user-agent": "OwnBot-media/1.0" } as const;
const unavailable = () => new WorkspaceError("unavailable");

function requestHop(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const direct = process.env.OWNBOT_WEB_ACCESS === "true";
  const agent = direct ? undefined : new Agent({
    proxyEnv: { HTTPS_PROXY: process.env.HTTPS_PROXY || SANDBOX_EGRESS_PROXY_URL, NO_PROXY: "" },
  });
  // The proxy resolves and checks public destinations in restricted mode. On a routed bridge,
  // validate and pin the DNS answer here as well, including addresses local to this container.
  return new Promise((resolve, reject) => {
    const options: RequestOptions & { autoSelectFamily: false } = {
      signal, agent: agent ?? false, autoSelectFamily: false, headers: VISUAL_MEDIA_HEADERS,
      ...(direct ? { lookup(hostname, _options, done) {
        lookup(hostname, { all: true }, (error, addresses) => {
          const first = addresses?.[0];
          if (error || !first || addresses.some(({ address }) => classifyAddress(address) !== "public")) {
            done(unavailable(), "", 4);
          } else done(null, first.address, first.family);
        });
      } } : {}),
    };
    const request = get(url, options, (response) => {
      response.once("close", () => agent?.destroy());
      resolve(response);
    });
    request.on("error", (error) => {
      agent?.destroy();
      reject(error);
    });
  });
}

export async function openVisualMedia(raw: string, maxBytes: number, parent: AbortSignal, open = requestHop) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(VISUAL_MEDIA_LIMITS.timeoutMs)]);
  let url = visualMediaUrl(raw);
  for (let hop = 0; url && hop <= VISUAL_MEDIA_LIMITS.redirects; hop++) {
    signal.throwIfAborted();
    const address = hostAddress(url.hostname);
    if (address && classifyAddress(address) !== "public") throw unavailable();
    const response = await open(url, signal);
    if (redirects.has(response.statusCode ?? 0)) {
      response.destroy();
      const { location } = response.headers;
      if (!location || hop === VISUAL_MEDIA_LIMITS.redirects || /[\s\\\p{Cc}\p{Surrogate}]/u.test(location)) throw unavailable();
      url = visualMediaUrl(URL.parse(location, url)?.href ?? "");
      continue;
    }
    if (response.statusCode !== 200 || (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
      response.destroy();
      throw unavailable();
    }
    const length = response.headers["content-length"];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
      response.destroy();
      throw new WorkspaceError("too_large");
    }
    return { response, length, signal };
  }
  throw unavailable();
}

export async function* boundedVisualMedia(chunks: AsyncIterable<Buffer>, maxBytes: number) {
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.length;
    if (size > maxBytes) throw new WorkspaceError("too_large");
    yield chunk;
  }
}
