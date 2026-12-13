export type HostRequest = (path: string, init?: RequestInit) => Promise<Response>;

const DEVELOPMENT_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "10.0.2.2"]);

export function hostOrigin(address: string, development: boolean): string {
  const value = address.trim();
  if (!/^https?:\/\/[^/?#\\\s]+\/?$/i.test(value)) throw new Error("Enter an OwnBot origin such as https://ownbot.example.");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Check the hostname and port, then try again."); }
  if (url.username || url.password || value.includes("@")) throw new Error("Enter an OwnBot origin without credentials.");
  if (url.protocol !== "https:" && !(development && DEVELOPMENT_HOSTS.has(url.hostname))) {
    throw new Error("Use HTTPS to connect to OwnBot.");
  }
  return url.origin;
}

export function createHostRequest(origin: string, key: string | undefined, transport: HostRequest): HostRequest {
  return async (path, init) => {
    // All callers use server API paths. Validate again before handling any credentials.
    if (!path.startsWith("/api/") || /[\\\u0000-\u001f]/.test(path)) throw new Error("Invalid OwnBot API path.");
    const url = new URL(path, origin);
    if (url.origin !== origin || !url.pathname.startsWith("/api/") || url.hash) throw new Error("Invalid OwnBot API path.");
    const headers = new Headers(init?.headers);
    headers.delete("cookie");
    headers.set("Cache-Control", "no-store");
    if (key) headers.set("Authorization", `Bearer ${key}`);
    else headers.delete("Authorization");
    const response = await transport(url.href, { ...init, headers, redirect: "error", credentials: "omit" });
    if (response.redirected || (response.status >= 300 && response.status < 400) ||
      (response.url && new URL(response.url).origin !== origin)) {
      await response.body?.cancel();
      throw new Error("OwnBot returned a redirect. Enter its final HTTPS origin.");
    }
    return response;
  };
}

export function foregroundRequest(request: HostRequest, signal: AbortSignal): HostRequest {
  return async (path, init) => {
    const requestSignal = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    if (requestSignal.aborted) throw requestSignal.reason;
    return request(path, { ...init, signal: requestSignal });
  };
}
