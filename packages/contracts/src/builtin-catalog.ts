import { z } from "zod";

export const CatalogCategorySchema = z.enum(["coding", "design", "writing", "research", "sales", "data", "productivity", "operations", "personal"]);
export type CatalogCategory = z.infer<typeof CatalogCategorySchema>;

export const CatalogSourceSchema = z.enum(["ownbot", "pstack", "openai", "anthropic"]);
export type CatalogSource = z.infer<typeof CatalogSourceSchema>;
