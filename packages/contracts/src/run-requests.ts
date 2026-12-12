import { z } from "zod";
import { z as wireZod } from "zod/v4";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";

const legacyBinaryPart = z.object({
  type: z.literal("binary"), mimeType: z.string(),
  id: z.string().optional(), url: z.string().optional(), data: z.string().optional(), filename: z.string().optional(),
}).refine(({ id, url, data }) => Boolean(id || url || data));

function upgradeLegacyPart(part: unknown): unknown {
  const legacy = legacyBinaryPart.safeParse(part);
  if (!legacy.success) {
    if (part && typeof part === "object" && "metadata" in part && part.metadata === null) {
      return { ...part, metadata: undefined };
    }
    return part;
  }
  const { mimeType, data, url, id } = legacy.data;
  return { type: "document", source: data ? { type: "data", value: data, mimeType }
    : url ? { type: "url", value: url, mimeType } : { type: "file", value: id, mimeType } };
}

export const RunSubmissionSchema = wireZod.preprocess((raw, context) => {
  if (!raw || typeof raw !== "object") return raw;
  const body = raw as Record<string, unknown>;
  if (typeof body.protocolVersion === "string" && /^1\.(0|[1-9]\d*)$/.test(body.protocolVersion)) return body;
  if (!Array.isArray(body.tools) || !Array.isArray(body.context)) {
    context.addIssue({ code: "custom", message: "Legacy submission requires tools and context arrays." });
  }
  const messages = Array.isArray(body.messages) ? body.messages.map((message) => {
    if (message?.role === "user" && Array.isArray(message.content)) {
      return { ...message, content: message.content.map(upgradeLegacyPart) };
    }
    if (message?.role === "tool" && Array.isArray(message.content)) {
      context.addIssue({ code: "custom", message: "Legacy tool messages require text content." });
    }
    return message;
  }) : body.messages;
  const tools = Array.isArray(body.tools) ? body.tools.map((tool) => tool?.parameters === null
    ? { ...tool, parameters: undefined } : tool) : body.tools;
  return { ...body, messages, tools, forwardedProps: body.forwardedProps ?? undefined };
}, RunAgentInputSchema);

export const RunIdSchema = z.string().uuid().transform((id) => id.toLowerCase());
export const StopRunResponseSchema = z.object({ status: z.literal("stopping") }).strict();
export const RunCursorSchema = z.string().regex(/^\d+$/).transform(Number).refine(Number.isSafeInteger);
