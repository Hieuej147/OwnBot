import { fileTransferIdle } from "../../../packages/contracts/src/artifacts.ts";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DESKTOP_MAX_DOWNLOADS, type DesktopDownload, type DesktopResult } from "../../../packages/contracts/src/sandbox-desktop.ts";
import { workspaceFreeBytes, workspaceReserveBytes } from "./workspace.ts";
import type { BrowserWorkspace } from "./browser-workspace.ts";
import type { createCdp } from "./desktop-operations.ts";

const guidFormat = /^[0-9a-f-]{36}$/i;
type Download = { name: string; state: "pending" | "completed" | "interrupted" | "too_large" | "insufficient_space" };
export type BrowserResult = Extract<DesktopResult, { url: string } | { error: string }>;

export async function trackBrowserDownloads(
  cdp: ReturnType<typeof createCdp>, frames: Set<string>, staging: string, workspace: BrowserWorkspace,
  redact: (text: string) => string, parent: AbortSignal,
  execute: (signal: AbortSignal, expectDownload: () => void) => Promise<BrowserResult>,
): Promise<BrowserResult> {
  const directory = await mkdtemp(join(staging, "downloads-"));
  const reserve = workspaceReserveBytes();
  const downloads = new Map<string, Download>();
  const outstanding = new Map<string, Promise<unknown>>();
  const connection = AbortSignal.any([parent, cdp.signal]);
  const idle = fileTransferIdle(connection, 17_000);
  const { signal } = idle;
  let expected = false;
  let began!: () => void;
  const first = new Promise<void>((resolve) => { began = resolve; });
  const cancel = (guid: string) => {
    if (outstanding.has(guid)) return;
    if (outstanding.size >= 32) { cdp.disconnect(); return; }
    const pending = cdp.call("Browser.cancelDownload", { guid }, undefined, AbortSignal.timeout(1_000));
    outstanding.set(guid, pending);
    void pending.catch(() => undefined).finally(() => outstanding.delete(guid));
  };
  const unsubscribe = cdp.subscribe(({ method, params }) => {
    if (method !== "Browser.downloadWillBegin" && method !== "Browser.downloadProgress") return;
    const { guid, frameId, suggestedFilename, state, receivedBytes, totalBytes } = params as {
      guid: string; frameId: string; suggestedFilename: string; state: string; receivedBytes?: number; totalBytes?: number;
    };
    if (!guidFormat.test(guid)) return;
    if (method === "Browser.downloadWillBegin") {
      if (!frames.has(frameId) || downloads.size >= DESKTOP_MAX_DOWNLOADS || signal.aborted) cancel(guid);
      else {
        const available = workspaceFreeBytes(directory) >= reserve;
        downloads.set(guid, { name: suggestedFilename, state: available ? "pending" : "insufficient_space" });
        if (!available) cancel(guid);
        idle.progress();
        began();
      }
      return;
    }
    const download = downloads.get(guid);
    if (download?.state !== "pending") return;
    idle.progress();
    if (Math.max(receivedBytes ?? 0, totalBytes ?? 0) > (workspace.maxBytes ?? Number.MAX_SAFE_INTEGER)) {
      download.state = "too_large";
      cancel(guid);
    } else if (workspaceFreeBytes(directory) < reserve + Math.max(0, (totalBytes ?? 0) - (receivedBytes ?? 0))) {
      download.state = "insufficient_space";
      cancel(guid);
    } else if (state === "completed") download.state = "completed";
    else if (state === "canceled") download.state = "interrupted";
  });
  try {
    await cdp.call("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: directory, eventsEnabled: true }, undefined, signal);
    const result = await execute(signal, () => { expected = true; });
    if (!downloads.size && !signal.aborted) {
      await Promise.race([first, delay(expected ? 700 : 250, undefined, { signal }).catch(() => undefined)]);
    }
    while (!signal.aborted && [...downloads.values()].some(({ state }) => state === "pending")) {
      await delay(50, undefined, { signal }).catch(() => undefined);
    }
    const saved: DesktopDownload[] = [];
    for (const [guid, { name, state }] of downloads) {
      if (state !== "completed" || connection.aborted) {
        saved.push({ error: state === "too_large" || state === "insufficient_space" ? state : "interrupted" });
        continue;
      }
      try {
        const source = join(directory, guid);
        const file = await lstat(source);
        if (!file.isFile() || file.nlink !== 1) throw new Error("Invalid browser download");
        const sanitized = typeof name === "string" && redact(name) === name
          ? name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[^A-Za-z0-9]+/, "").slice(0, 120) : "";
        const deadline = AbortSignal.any([connection, AbortSignal.timeout(2_000)]);
        const path = await workspace.download(source, sanitized || "download", file.size, deadline);
        saved.push({ path, size: file.size });
      } catch {
        saved.push({ error: connection.aborted ? "interrupted" : "failed" });
      }
    }
    if (!saved.length && expected) saved.push({ error: signal.aborted ? "interrupted" : "failed" });
    return saved.length ? { ...result, downloads: saved } : result;
  } finally {
    for (const [guid, download] of downloads) if (download.state === "pending") cancel(guid);
    await cdp.call("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: false }, undefined, AbortSignal.timeout(1_000))
      .catch(cdp.disconnect);
    idle.close();
    unsubscribe();
    await Promise.allSettled(outstanding.values());
    await rm(directory, { recursive: true, force: true });
  }
}
