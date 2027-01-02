import { Hono } from "hono";
import { ArtifactListQuerySchema, CHAT_UPLOAD_NAME_HEADER, RunIdSchema } from "@ownbot/contracts";
import { RequestError } from "../http/errors.ts";
import type { createArtifactService } from "../services/artifacts.ts";

function artifactId(raw: string): string {
  const id = RunIdSchema.safeParse(raw);
  if (!id.success) throw new RequestError("not_found");
  return id.data;
}

export function artifactRoutes(service: ReturnType<typeof createArtifactService>): Hono {
  return new Hono()
    .get("/", async (c) => {
      const query = ArtifactListQuerySchema.safeParse(c.req.query());
      if (!query.success) throw new RequestError("invalid_query");
      return c.json(await service.list(c.get("actorId"), query.data));
    })
    .get("/uploads/config", async (c) => c.json(await service.uploadConfig(c.get("actorId"), c.req.query("limits") !== "2", c.get("hostOwnerId"))))
    .put("/uploads/:botId/:uploadId", async (c) => c.json(await service.upload(
      c.get("actorId"), artifactId(c.req.param("botId")), artifactId(c.req.param("uploadId")), {
        encodedName: c.req.header(CHAT_UPLOAD_NAME_HEADER),
        contentLength: c.req.header("content-length"), body: c.req.raw.body, signal: c.req.raw.signal,
      }, c.get("hostOwnerId"),
    )))
    .delete("/uploads/:botId/:uploadId", async (c) => {
      await service.discardUpload(c.get("actorId"), artifactId(c.req.param("botId")), artifactId(c.req.param("uploadId")));
      return c.body(null, 204);
    })
    .get("/:id", async (c) => c.json(await service.summary(c.get("actorId"), artifactId(c.req.param("id")))))
    .get("/:id/content", (c) => {
      const mode = c.req.query("preview") === "1" ? "preview" : c.req.query("inline") === "1" ? "inline" : "download";
      return service.content(c.get("actorId"), artifactId(c.req.param("id")), mode, c.req.header("range"));
    });
}
