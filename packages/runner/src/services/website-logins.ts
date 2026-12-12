import { randomUUID } from "node:crypto";
import { SecretStoreError, websiteLoginCipher } from "@ownbot/adapters";
import { WebsiteLoginFillSchema, WebsiteLoginSchema, type WebsiteLoginInput } from "@ownbot/contracts";
import { createWebsiteLogin, deleteWebsiteLogin, findWebsiteLogin, getWebsiteLogin, recordWebsiteLoginUse,
  listWebsiteLogins, ownsWebsiteLoginBot, rotateWebsiteLogin, type Db } from "@ownbot/db";

type Scope = { userId: string; botId: string };
type LoginScope = Scope & { id: string };
type Metadata = NonNullable<Awaited<ReturnType<typeof getWebsiteLogin>>>;
const response = (row: Metadata) => WebsiteLoginSchema.parse({ ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() });

export function createWebsiteLoginStore(db: Db, encryptionKey: string | undefined) {
  const cipher = websiteLoginCipher(encryptionKey);
  const requireBot = async (scope: Scope) => {
    if (!await ownsWebsiteLoginBot(db, scope)) throw new SecretStoreError("not_found");
  };
  const get = async (scope: LoginScope) => {
    await requireBot(scope);
    const row = await getWebsiteLogin(db, scope);
    if (!row) throw new SecretStoreError("not_found");
    return row;
  };
  return {
    requireBot,
    async list(scope: Scope) {
      await requireBot(scope);
      return (await listWebsiteLogins(db, scope)).map(response);
    },
    async get(scope: LoginScope) { return response(await get(scope)); },
    async create(scope: Scope, input: WebsiteLoginInput) {
      const { name, origin } = input;
      const fields = input.fields.map(({ label, hidden }) => ({ label, hidden }));
      const row = { ...scope, id: randomUUID(), name, origin, fields };
      const created = await createWebsiteLogin(db, { ...row, ciphertext: await cipher.seal(row, input.fields.map(({ value }) => value)) });
      if (created.status !== "created") throw new SecretStoreError(created.status);
      return response(created.login);
    },
    async rotate(scope: LoginScope, input: { fields: WebsiteLoginInput["fields"] }) {
      const current = await get(scope);
      const fields = input.fields.map(({ label, hidden }) => ({ label, hidden }));
      const ciphertext = await cipher.seal({ ...scope, ...current, fields }, input.fields.map(({ value }) => value));
      const row = await rotateWebsiteLogin(db, scope, { fields, ciphertext });
      if (!row) throw new SecretStoreError("not_found");
      return response(row);
    },
    async remove(scope: LoginScope) {
      if (!await deleteWebsiteLogin(db, scope)) throw new SecretStoreError("not_found");
    },
    /** Resolve labels (or Rakazo's first visible/hidden field aliases) only inside a governed call. */
    async fill(scope: Scope, name: string, label: string) {
      const record = await findWebsiteLogin(db, scope, name);
      if (!record) throw new SecretStoreError("not_found");
      const field = label.toLowerCase();
      const exact = record.fields.findIndex((entry) => entry.label.toLowerCase() === field);
      const index = exact >= 0 ? exact : record.fields.findIndex(({ hidden }) =>
        field === (hidden ? "password" : "username"));
      if (index < 0) throw new SecretStoreError("not_found");
      const values = await cipher.open({ ...scope, ...record });
      const fill = WebsiteLoginFillSchema.safeParse({ origin: record.origin, hidden: record.fields[index]!.hidden,
        value: Array.isArray(values) ? values[index] : undefined,
      });
      if (!fill.success) throw new SecretStoreError("secrets_unavailable");
      await recordWebsiteLoginUse(db, { ...scope, id: record.id });
      return fill.data;
    },
  };
}

export type WebsiteLoginStore = ReturnType<typeof createWebsiteLoginStore>;
