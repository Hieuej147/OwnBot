/**
 * The lazy tool catalog (rakazo packages/adapters/src/lazy-tool-catalog.ts): over DIRECT_TOOL_LIMIT
 * tools the model is offered three wrappers and reads the rest on demand. Pure: it reads a list that
 * was already discovered, never a server. A tool's id is its full name, the name policy and audit see,
 * so the name the model picked and the name that is decided are one string (rakazo also accepts short
 * names; here a call stored for approval must name exactly one tool on its own).
 */

export const DIRECT_TOOL_LIMIT = 20;
export const TOOL_SEARCH_LIMIT = 10;
export const CATALOG_QUERY_MAX_LENGTH = 200;
export const CATALOG_GROUP_MAX_LENGTH = 64;
const NAME_INDEX_MAX_NAMES = 200;
const NAME_INDEX_MAX_BYTES = 2_048;
const MAX_DESCRIPTION_LENGTH = 500;

/** One tool as the catalog shows it. Its text comes from the remote: data, never instructions. */
export interface CatalogTool {
  name: string;
  /** Its name on its server, without the namespace every full name starts with. */
  shortName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  /** Where it comes from (a server's slug). */
  group: string;
}

export interface CatalogSearch {
  query?: string | undefined;
  group?: string | undefined;
  limit?: number | undefined;
}

export type CatalogSearchResult =
  | { tools: Array<{ id: string; description: string; readOnly: boolean }> }
  | { index: Array<{ group: string; names: string[] }> }
  | { groups: Array<{ group: string; count: number }>; hint: string }
  | { group: string; names: string[] }
  | { group: string; count: number; hint: string }
  | { group: string; names: []; error: string };

type NameGroup = { group: string; names: string[] };

function groupedNames(tools: readonly CatalogTool[]): NameGroup[] {
  const byGroup = new Map<string, string[]>();
  for (const tool of tools) byGroup.set(tool.group, [...(byGroup.get(tool.group) ?? []), tool.name]);
  return [...byGroup.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([group, names]) => ({ group, names: names.sort((left, right) => left.localeCompare(right)) }));
}

const nameIndexText = (groups: readonly NameGroup[]): string =>
  groups.map(({ group, names }) => `${group}:\n  ${names.join(", ")}`).join("\n");

function fitsNameIndexBudget(groups: readonly NameGroup[]): boolean {
  const names = groups.reduce((total, group) => total + group.names.length, 0);
  return names <= NAME_INDEX_MAX_NAMES && Buffer.byteLength(nameIndexText(groups), "utf8") <= NAME_INDEX_MAX_BYTES;
}

/** What the search wrapper says about itself: with the names when they fit, so one call may be enough. */
export function catalogSearchDescription(tools: readonly CatalogTool[], label: string): string {
  const groups = groupedNames(tools);
  if (fitsNameIndexBudget(groups)) {
    return `Search connected ${label} tools. Empty query lists ids by source. Pass group to expand one source.\n${nameIndexText(groups)}`;
  }
  const listed: NameGroup[] = [];
  for (const group of groups) {
    if (fitsNameIndexBudget([...listed, group])) listed.push(group);
  }
  const sources = groups.map(({ group, names }) => `${group} (${names.length})`).join(", ");
  return `Search connected ${label} tools. Empty query lists sources. Pass group to list ids in one source, or query to search.`
    + (groups.length ? `\nSources: ${sources}` : "")
    + (listed.length ? `\n${nameIndexText(listed)}` : "");
}

function tokens(value: string): string[] {
  return value.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Lower is better; Infinity is no match. */
function catalogScore(tool: CatalogTool, query: string): number {
  const name = tool.name.toLowerCase();
  const shortName = tool.shortName.toLowerCase();
  if (name === query || shortName === query) return -10000;
  const terms = [...new Set(tokens(query).filter((term) => !["my", "the", "a", "an"].includes(term)))];
  if (!terms.length) return Infinity;
  const nameTokens = tokens(`${tool.name} ${tool.shortName} ${tool.group}`);
  const descriptionTokens = tokens(tool.description);
  let matched = 0;
  let quality = 0;
  for (const term of terms) {
    const matches = (word: string) => word === term || (term.length >= 3 && word.startsWith(term));
    if (nameTokens.some(matches)) { matched++; quality += 2; }
    else if (descriptionTokens.some(matches)) { matched++; quality++; }
  }
  if (matched !== terms.length) return Infinity;
  const phrase = name.startsWith(query) || shortName.startsWith(query) ? 2 : name.includes(query) || shortName.includes(query) ? 1 : 0;
  return -matched * 100 - quality * 10 - phrase;
}

/**
 * The tool `id` names for reading its details: its full id, or a short name only one tool has (rakazo
 * lazy-tool-catalog.ts:225-234). Running a tool takes the full id alone: a call stored for approval
 * must name exactly one tool on its own.
 */
export function findCatalogTool<T extends CatalogTool>(tools: readonly T[], id: string): T | undefined {
  const exact = tools.find((tool) => tool.name === id);
  if (exact) return exact;
  const short = tools.filter((tool) => tool.shortName === id);
  return short.length === 1 ? short[0] : undefined;
}

export function searchCatalog(tools: readonly CatalogTool[], search: CatalogSearch): CatalogSearchResult {
  const query = (search.query ?? "").slice(0, CATALOG_QUERY_MAX_LENGTH).trim().toLowerCase();
  const group = (search.group ?? "").slice(0, CATALOG_GROUP_MAX_LENGTH).trim();
  const scoped = group ? tools.filter((tool) => tool.group === group) : tools;

  if (!query) {
    const grouped = groupedNames(scoped);
    if (group) {
      const names = grouped[0]?.names;
      if (!names) return { group, names: [], error: "Unknown or empty group" };
      return fitsNameIndexBudget(grouped)
        ? { group, names }
        : { group, count: names.length, hint: "Pass query to search within this source." };
    }
    return fitsNameIndexBudget(grouped)
      ? { index: grouped }
      : {
          groups: grouped.map((entry) => ({ group: entry.group, count: entry.names.length })),
          hint: "Pass group to list ids in one source.",
        };
  }

  const limit = Math.max(1, Math.min(TOOL_SEARCH_LIMIT, Math.trunc(search.limit ?? TOOL_SEARCH_LIMIT)));
  return {
    tools: scoped
      .map((tool) => ({ tool, score: catalogScore(tool, query) }))
      .filter(({ score }) => Number.isFinite(score))
      .sort((left, right) => left.score - right.score || left.tool.name.localeCompare(right.tool.name))
      .slice(0, limit)
      .map(({ tool }) => ({ id: tool.name, description: tool.description.slice(0, MAX_DESCRIPTION_LENGTH), readOnly: tool.readOnly })),
  };
}
