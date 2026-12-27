import { Hono, type Context } from "hono";
import { GatewaySignInAnswerSchema, PersonalGatewayProviderSchema, PERSONAL_SIGN_IN_PROVIDERS, PersonalProviderAnswerSchema, PersonalProviderFlowIdSchema, ProviderIdSchema } from "@ownbot/contracts";
import { RequestError } from "../http/errors.ts";
import type { createPersonalGatewaySignIn, PersonalProviders } from "../services/personal-providers.ts";
import { parseBody } from "./bots.ts";

function scope(c: Context, catalog = false) {
  const provider = ProviderIdSchema.safeParse(c.req.param("provider"));
  const credentialId = c.get("authCredentialId") ?? (catalog && c.get("credential") === "single_user" ? "single_user" : undefined);
  if (!provider.success || !credentialId || (!catalog && c.get("actor").role === "owner")) throw new RequestError("not_found");
  return { provider: provider.data, actor: { userId: c.get("actorId"), credentialId, checkCredential: c.get("checkCredential") } };
}

function gatewayScope(c: Context) {
  const { provider, actor } = scope(c, true);
  const parsed = PersonalGatewayProviderSchema.safeParse(provider);
  if (!parsed.success) throw new RequestError("not_found");
  return { provider: parsed.data, actor, signal: c.req.raw.signal };
}

function flowId(c: Context) {
  const parsed = PersonalProviderFlowIdSchema.safeParse(c.req.param("flowId"));
  if (!parsed.success) throw new RequestError("not_found");
  return parsed.data;
}

export function personalProviderRoutes(service: PersonalProviders, gateway: ReturnType<typeof createPersonalGatewaySignIn>) {
  const app = new Hono();
  app.post("/:provider/gateway/login", async (c) => {
    const { provider, actor, signal } = gatewayScope(c);
    return c.json(await gateway.start(actor, provider, signal));
  });
  app.post("/:provider/gateway/login/:flowId/poll", async (c) => {
    const { provider, actor, signal } = gatewayScope(c);
    return c.json(await gateway.flow(actor, provider, flowId(c), "poll", signal));
  });
  app.post("/:provider/gateway/login/:flowId/answer", async (c) => {
    const { provider, actor, signal } = gatewayScope(c);
    const id = flowId(c);
    const answer = GatewaySignInAnswerSchema.safeParse(await c.req.json().catch(() => null));
    if (!answer.success) throw new RequestError("not_found");
    return c.json(await gateway.flow(actor, provider, id, answer.data, signal));
  });
  app.post("/:provider/gateway/login/:flowId/cancel", async (c) => {
    const { provider, actor, signal } = gatewayScope(c);
    await gateway.cancel(actor, provider, flowId(c), signal);
    return c.body(null, 204);
  });
  app.post("/:provider/gateway/disconnect", async (c) => {
    const { provider, actor, signal } = gatewayScope(c);
    await gateway.disconnect(actor, provider, signal);
    return c.body(null, 204);
  });
  app.get("/:provider/models", async (c) => {
    const { provider, actor } = scope(c, true);
    c.header("Cache-Control", "private, no-store");
    return c.json(await service.models(actor.userId, provider, c.get("actor").role === "owner"));
  });
  app.get("/:provider/usage", async (c) => {
    const { provider, actor } = scope(c);
    return c.json(await service.usage(actor.userId, provider));
  });
  app.post("/:provider/login", async (c) => {
    const { provider, actor } = scope(c);
    if (!PERSONAL_SIGN_IN_PROVIDERS.includes(provider)) throw new RequestError("not_found");
    return c.json(await service.start(actor, provider));
  });
  app.get("/:provider/login/:flowId", async (c) => {
    const { provider, actor } = scope(c);
    return c.json(await service.flow(actor, provider, flowId(c), "poll"));
  });
  app.post("/:provider/login/:flowId/answer", async (c) => {
    const { provider, actor } = scope(c);
    return c.json(await service.flow(actor, provider, flowId(c), await parseBody(c, PersonalProviderAnswerSchema)));
  });
  app.post("/:provider/login/:flowId/cancel", async (c) => {
    const { provider, actor } = scope(c);
    await service.flow(actor, provider, flowId(c), "cancel");
    return c.body(null, 204);
  });
  app.post("/:provider/disconnect", async (c) => {
    const { provider, actor } = scope(c);
    await service.disconnect(actor.userId, provider);
    return c.body(null, 204);
  });
  return app;
}
