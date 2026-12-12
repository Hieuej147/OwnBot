import { z } from "zod";

const WORKSPACE_PREFIX = "workspace:";

function normalizeResource(resource: string): string | undefined {
  if (resource === "browser" || resource === "host" || resource === "none") return resource;
  if (!resource.startsWith("workspace:/") || resource.includes("\0")) return undefined;

  // Paths name folders in a bot computer. Resolve POSIX components without consulting the host.
  const components: string[] = [];
  for (const component of resource.slice(WORKSPACE_PREFIX.length).split("/")) {
    if (component === "..") components.pop();
    else if (component && component !== ".") components.push(component);
  }
  const normalized = `${WORKSPACE_PREFIX}/${components.join("/")}`;
  return normalized.length <= 4096 ? normalized : undefined;
}

export const ChannelTaskResourcesSchema = z.array(z.string()).max(64).transform((resources, ctx) => {
  const keys = new Set<string>();
  for (const [index, resource] of resources.entries()) {
    const key = normalizeResource(resource);
    if (key === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [index],
        message: "Use browser, host, none, or workspace:/ followed by an absolute POSIX path within the key size limit.",
      });
    } else if (key !== "none") {
      keys.add(key);
    }
  }
  return [...keys];
}).describe("Coordinate shared work across bot contexts. Use browser or workspace:/path for a reservation. Omit resources or use none when no reservation is needed. The legacy host key also reserves nothing. Resource keys grant no access.");
