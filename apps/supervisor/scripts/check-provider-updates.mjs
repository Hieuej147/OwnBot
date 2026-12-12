import { ProviderIdSchema } from "../../../packages/contracts/src/providers.ts";
import { createReleaseReader, fetchProviderRelease, sourceProvider, upstreamPinReason } from "../src/provider-upstream.ts";
import { blockedVersion } from "../src/provider-update-checks.ts";
import { inspectProviderRelease } from "../src/provider-lock.ts";

const read = createReleaseReader();
const results = new Map();
for (const id of ProviderIdSchema.options) {
  const source = sourceProvider(id);
  if (!results.has(source)) {
    let unverified = false;
    const release = await fetchProviderRelease(source, read, () => { unverified = true; }).catch((error) => error);
    results.set(source, { release, unverified });
  }
  const { release, unverified } = results.get(source);
  const pin = inspectProviderRelease(id)?.version;
  const offered = release && !(release instanceof Error) && !blockedVersion(id, release.version);
  const reason = release instanceof Error ? "publisher check failed" : upstreamPinReason(id)
    ?? (unverified ? "publisher metadata did not verify the release" : "no newer verified release");
  console.log(`${id}: ${offered ? release.version : pin ? `${pin} (${reason})` : "unmanaged"}`);
}
