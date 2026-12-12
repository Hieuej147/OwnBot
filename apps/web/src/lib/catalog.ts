import { type CatalogCategory, type CatalogSource } from "@ownbot/contracts";

export const catalogCategories: Record<CatalogCategory, string> = {
  coding: "Coding",
  design: "Design",
  writing: "Writing",
  research: "Research",
  sales: "Sales",
  data: "Data & analytics",
  productivity: "Productivity",
  operations: "Operations",
  personal: "Personal",
};

export const catalogSources: Record<CatalogSource, string> = {
  ownbot: "OwnBot",
  pstack: "pstack",
  openai: "OpenAI",
  anthropic: "Anthropic",
};

export const catalogAttribution: Record<CatalogSource, string> = {
  ...catalogSources,
  pstack: "pstack · MIT · Lauren Tan",
  openai: "OpenAI · Apache-2.0",
  anthropic: "Anthropic · Apache-2.0",
};

export function matchesCatalogSearch(query: string, ...fields: (string | undefined)[]) {
  const text = fields.filter(Boolean).join(" ").toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every((word) => text.includes(word));
}
