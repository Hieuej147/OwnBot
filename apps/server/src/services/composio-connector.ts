import { COMPOSIO_CONNECT_TTL_MS } from "@ownbot/contracts";
import type { ConnectorCatalogItem } from "@ownbot/adapter-kit";
import { type ComposioClient, ComposioRequestError, type ComposioSettings } from "@ownbot/adapters";
import { logEvent } from "@ownbot/runner/logging/logger.ts";
import { createComposioToolListing, logComposioFailure } from "@ownbot/runner/tools/governed.ts";
import type { ManagedConnector } from "./connections.ts";

const CATALOG_TTL_MS = 60 * 60 * 1000;

/** A logo the browser may load: an https URL without credentials (it is shown as is, from Composio's CDN). */
function logoUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The app catalog (rakazo PluginsOverlay): each allowed toolkit with Composio's display name and logo.
 * Only the configured allowlist is ever listed. Composio's answer is cached for an hour; when it cannot
 * be reached the slugs are listed without logos and asked again next time.
 */
export function createToolkitCatalog(input: {
  toolkits: ReadonlySet<string>;
  describe(input: { slugs: readonly string[]; signal: AbortSignal }): Promise<ConnectorCatalogItem[]>;
  now?: () => number;
}) {
  const now = input.now ?? Date.now;
  let cached: { at: number; items: ConnectorCatalogItem[] } | undefined;
  return async (signal: AbortSignal): Promise<ConnectorCatalogItem[]> => {
    if (cached && now() - cached.at < CATALOG_TTL_MS) return cached.items;
    const slugs = [...input.toolkits].sort();
    let found: ConnectorCatalogItem[] = [];
    let complete = true;
    try {
      found = await input.describe({ slugs, signal });
    } catch (error) {
      if (!(error instanceof ComposioRequestError)) throw error;
      logComposioFailure({ operation: "catalog", toolkit: null, error });
      complete = false;
    }
    const bySlug = new Map(found.map((item) => [item.slug.toLowerCase(), item]));
    const items = slugs.map((slug) => {
      const info = bySlug.get(slug);
      return { slug, name: (info?.name.trim() || slug).slice(0, 200), logo: logoUrl(info?.logo) };
    });
    if (complete) cached = { at: now(), items };
    return items;
  };
}

/** Composio as the connections service's managed connector: its toolkits are the apps. */
export function composioManagedConnector(settings: ComposioSettings, client: ComposioClient): ManagedConnector {
  return {
    accounts: client,
    apps: settings.toolkits,
    connect: settings.connectMode === "verifier" ? { connectMode: "verifier", publicOrigin: settings.publicOrigin } : { connectMode: "reconcile" },
    connectTtlMs: COMPOSIO_CONNECT_TTL_MS,
    listTools: createComposioToolListing({ settings, client }),
    catalog: createToolkitCatalog({ toolkits: settings.toolkits, describe: (input) => client.describeToolkits(input) }),
    requestFailed: ({ operation, app }, error) => {
      if (!(error instanceof ComposioRequestError)) return false;
      logComposioFailure({ operation, toolkit: app, error });
      return true;
    },
    cleanupFailed: (app) => logEvent({ event: "composio.account_cleanup_failed", toolkit: app }),
  };
}
