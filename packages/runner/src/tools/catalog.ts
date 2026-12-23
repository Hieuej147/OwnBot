import { providerMcpToolSchema } from "@ownbot/adapters";
import {
  OWNBOT_TOOL_NAMESPACES, TOOL_CALL, TOOL_DESCRIBE, TOOL_RESULT_MAX_BYTES, TOOL_SEARCH,
  ownBotCatalogId, ownBotToolNamespace,
} from "@ownbot/contracts";
import { z } from "zod";
import { defineTool } from "./define-tool.ts";
import { ToolCallError, type RegisteredTool, type ToolRegistry } from "./types.ts";

const MAX_HITS = 10;
const MAX_SCHEMAS = 3;
const MAX_INDEX_NAMES = 200;
const MAX_INDEX_BYTES = 2048;
const MAX_ID_LENGTH = 128;
const catalogNames = new Set<string>([TOOL_SEARCH, TOOL_DESCRIBE, TOOL_CALL]);
const optionalWords = new Set(["my", "the", "a", "an"]);

const searchInput = z.object({
  query: z.string().max(200).optional(),
  group: z.string().max(64).optional(),
  limit: z.number().int().min(1).max(MAX_HITS).optional(),
}).strict();
const catalogId = z.string().min(1).max(MAX_ID_LENGTH + "ownbot_browser.".length).refine((id) => {
  const length = ownBotCatalogId(id).length;
  return length >= 1 && length <= MAX_ID_LENGTH;
}, "Expected a tool ID of 1 to 128 characters, excluding its matching namespace");
const describeInput = z.object({ id: catalogId }).strict();
const callInput = z.object({
  id: catalogId.describe("The target tool ID"),
  arguments: z.record(z.unknown()).describe("The target tool arguments, matching its inputSchema"),
}).strict();

interface SourceListing {
  group: string;
  names: string[];
}

interface Hit {
  id: string;
  description: string;
  readOnly: boolean;
  inputSchema?: RegisteredTool["jsonSchema"];
}

interface SearchResult {
  tools: Hit[];
  guidance?: string[];
}

interface Match {
  tool: RegisteredTool;
  exact: boolean;
  nameMatches: number;
  namePrefix: boolean;
  strong: boolean;
}

function compareNames(a: string, b: string): number {
  return a.localeCompare(b) || (a === b ? 0 : a < b ? -1 : 1);
}

function sourceOf(tool: RegisteredTool): string {
  return tool.connector?.group ?? tool.area ?? "builtin";
}

function shortNameOf(tool: RegisteredTool): string {
  return tool.connector?.remoteName ?? tool.name;
}

function sourceIndex(tools: ToolRegistry): SourceListing[] {
  const sources = new Map<string, string[]>();
  for (const tool of tools) {
    const group = sourceOf(tool);
    const names = sources.get(group);
    if (names) names.push(tool.name);
    else sources.set(group, [tool.name]);
  }
  return [...sources].sort(([a], [b]) => compareNames(a, b))
    .map(([group, names]) => ({ group, names: names.sort(compareNames) }));
}

function indexText(index: readonly SourceListing[]): string {
  return index.map(({ group, names }) => `${group}:\n  ${names.join(", ")}`).join("\n");
}

function indexFits(index: readonly SourceListing[]): boolean {
  const count = index.reduce((total, { names }) => total + names.length, 0);
  return count <= MAX_INDEX_NAMES && Buffer.byteLength(indexText(index), "utf8") <= MAX_INDEX_BYTES;
}

function sourceCounts(index: readonly SourceListing[]) {
  return index.map(({ group, names }) => ({ group, count: names.length }));
}

function listSources(index: readonly SourceListing[], group: string) {
  if (!group) {
    return indexFits(index) ? { index } : {
      groups: sourceCounts(index), hint: "Pass group to list IDs from one source.",
    };
  }
  const source = index.find((entry) => entry.group === group);
  if (!source) return { group, names: [], error: "Unknown or empty group" };
  return indexFits([source]) ? source : {
    group, count: source.names.length, hint: "Pass a query to search within this source.",
  };
}

function searchDescription(index: readonly SourceListing[]): string {
  const usage = "Find tools by capability or exact ID. Empty query lists ids by source. Pass group to expand one source. "
    + `Strong matches include schemas and workflow guidance. Use ${TOOL_DESCRIBE} for missing schemas and ${TOOL_CALL} to run a tool.`;
  if (!index.length) return usage;
  if (indexFits(index)) return `${usage}\n${indexText(index)}`;

  const counts = sourceCounts(index).map(({ group, count }) => `${group} (${count})`).join(", ");
  const listed: SourceListing[] = [];
  for (const source of index) {
    if (indexFits([...listed, source])) listed.push(source);
  }
  return [`${usage}\nAvailable sources: ${counts}.`, indexText(listed)].filter(Boolean).join("\n");
}

function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

function camelCaseWords(text: string): string[] {
  return wordsOf(text.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2"));
}

function matchesWord(word: string, term: string): boolean {
  return word === term || (term.length >= 3 && word.startsWith(term));
}

function rankMatches(tools: ToolRegistry, query: string, group: string): Match[] {
  const dot = query.indexOf(".");
  const qualifier = dot < 0 ? "" : query.slice(0, dot);
  const qualified = OWNBOT_TOOL_NAMESPACES.some((namespace) => namespace === qualifier.toLowerCase());
  const nameQuery = qualified ? query.slice(dot + 1) : query;
  const foldedQuery = query.toLowerCase();
  const foldedNameQuery = nameQuery.toLowerCase();
  const queryWords = !qualified || qualifier === ownBotToolNamespace(foldedNameQuery) ? wordsOf(nameQuery) : [];
  const wholeWords = new Set(queryWords);
  const terms = [...wholeWords].filter((word) => !optionalWords.has(word));
  const matches: Match[] = [];

  for (const tool of tools) {
    const source = sourceOf(tool);
    if (group && source !== group) continue;
    const shortName = shortNameOf(tool);
    const names = tool.name === shortName ? [tool.name] : [tool.name, shortName];
    const exact = names.some((name) => {
      const folded = name.toLowerCase();
      return folded === foldedQuery || (qualified && qualifier === ownBotToolNamespace(name) && folded === foldedNameQuery);
    });
    if (exact) {
      matches.push({ tool, exact, nameMatches: 0, namePrefix: false, strong: true });
      continue;
    }
    if (!terms.length) continue;

    const nameWords = names.flatMap((name) => [wordsOf(name), camelCaseWords(name)]);
    const allNameWords = nameWords.flat();
    const missing = terms.filter((term) => !allNameWords.some((word) => matchesWord(word, term)));
    if (missing.length) {
      const otherWords = [...wordsOf(source), ...camelCaseWords(source), ...wordsOf(tool.description)];
      if (!missing.every((term) => otherWords.some((word) => matchesWord(word, term)))) continue;
    }
    const namePrefix = nameWords.some((words) => queryWords.every((term, index) => (
      index === queryWords.length - 1 ? matchesWord(words[index] ?? "", term) : words[index] === term
    )));
    const shortWords = wordsOf(shortName);
    const strong = shortWords.length > 0 && shortWords.every((word) => wholeWords.has(word));
    matches.push({ tool, exact, nameMatches: terms.length - missing.length, namePrefix, strong });
  }

  return matches.sort((a, b) => Number(b.exact) - Number(a.exact)
    || b.nameMatches - a.nameMatches || Number(b.namePrefix) - Number(a.namePrefix)
    || compareNames(a.tool.name, b.tool.name));
}

function toolSchema(tool: RegisteredTool) {
  return tool.jsonSchema ?? providerMcpToolSchema(tool.inputSchema);
}

function baseHit(tool: RegisteredTool): Hit {
  return { id: tool.name, description: tool.description, readOnly: tool.intent === "read" };
}

function resultFits(result: SearchResult): boolean {
  return Buffer.byteLength(JSON.stringify(result), "utf8") <= TOOL_RESULT_MAX_BYTES;
}

function searchHits(matches: readonly Match[]): SearchResult {
  let result: SearchResult = {
    tools: matches.map(({ tool }) => ({ ...baseHit(tool), description: tool.description.slice(0, 500) })),
  };
  while (!resultFits(result)) result.tools.pop();

  let schemas = 0;
  for (const [index, { tool, strong }] of matches.slice(0, result.tools.length).entries()) {
    if (schemas === MAX_SCHEMAS) break;
    if (!strong) continue;
    const tools = result.tools.slice();
    tools[index] = { ...tools[index]!, inputSchema: toolSchema(tool) };
    const guidance = [...new Set([...(result.guidance ?? []), ...(tool.guidance ?? [])])];
    const candidate = { tools, ...(guidance.length ? { guidance } : {}) };
    if (!resultFits(candidate)) continue;
    result = candidate;
    schemas++;
  }
  return result;
}

function unknownTool(): ToolCallError {
  return new ToolCallError("unknown_tool", "unknown or not authorized");
}

export function createCatalogTools(tools: ToolRegistry): { browse: ToolRegistry; execute: RegisteredTool } {
  const entries = tools.filter(({ name }) => !catalogNames.has(name));
  const byId = new Map(entries.map((tool) => [tool.name, tool]));
  const index = sourceIndex(entries);

  const search = defineTool({
    name: TOOL_SEARCH,
    description: searchDescription(index),
    inputSchema: searchInput,
    intent: "read",
    describe: () => ({}),
    async execute({ query = "", group = "", limit = MAX_HITS }, permit, context) {
      context.redeem(permit);
      const text = query.trim();
      const source = group.trim();
      if (!text) return listSources(index, source);
      return searchHits(rankMatches(entries, text, source).slice(0, limit));
    },
  });

  const describeEntry = defineTool({
    name: TOOL_DESCRIBE,
    description: "Load a tool's missing input schema and workflow guidance by ID or unique short name.",
    inputSchema: describeInput,
    intent: "read",
    describe: () => ({}),
    async execute({ id }, permit, context) {
      context.redeem(permit);
      const tool = byId.get(ownBotCatalogId(id)) ?? uniqueByShortName(entries, ownBotCatalogId(id));
      const guidance = [...new Set(tool.guidance)];
      return { ...baseHit(tool), inputSchema: toolSchema(tool), ...(guidance.length ? { guidance } : {}) };
    },
  });

  const call = defineTool({
    name: TOOL_CALL,
    description: "Run a tool by its full ID and supply the target's arguments as an object. "
      + 'Pass id and arguments side by side, for example {"id":"remember","arguments":{"text":"..."}}.',
    inputSchema: callInput,
    intent: "read",
    describe: () => ({}),
    resolveCall(input) {
      const tool = byId.get(ownBotCatalogId(callInput.parse(input).id));
      if (!tool) throw unknownTool();
      return tool;
    },
    async execute() {
      throw new Error("Catalog calls must be resolved by the governed caller");
    },
  });

  return { browse: [search, describeEntry], execute: call };
}

function uniqueByShortName(entries: ToolRegistry, id: string): RegisteredTool {
  const matches = entries.filter((entry) => shortNameOf(entry) === id);
  if (matches.length !== 1) throw unknownTool();
  return matches[0]!;
}
