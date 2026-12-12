import { z } from "zod";
import { WebsiteLoginFieldLabelSchema, WebsiteLoginNameSchema, WebsiteLoginOriginSchema, WebsiteLoginValueSchema } from "./sandbox-desktop.ts";

const field = z.object({ label: WebsiteLoginFieldLabelSchema, hidden: z.boolean() }).strict();
const fields = z.array(field.extend({ value: WebsiteLoginValueSchema })).min(1).max(8).refine(
  (entries) => new Set(entries.map(({ label }) => label.toLowerCase())).size === entries.length,
  "Each login field must have a distinct label",
);
export const WebsiteLoginIdSchema = z.string().uuid();
export const WebsiteLoginInputSchema = z.object({ name: WebsiteLoginNameSchema, origin: WebsiteLoginOriginSchema, fields }).strict();
export const WebsiteLoginUpdateSchema = WebsiteLoginInputSchema.pick({ fields: true });
export const WebsiteLoginSchema = WebsiteLoginInputSchema.extend({
  id: WebsiteLoginIdSchema,
  fields: z.array(field).min(1).max(8),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type WebsiteLoginInput = z.infer<typeof WebsiteLoginInputSchema>;
export type WebsiteLogin = z.infer<typeof WebsiteLoginSchema>;
export const WebsiteLoginResponseSchema = z.object({ login: WebsiteLoginSchema }).strict();
export const WebsiteLoginsResponseSchema = z.object({ logins: z.array(WebsiteLoginSchema) }).strict();
