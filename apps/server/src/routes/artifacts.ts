import { Hono } from "hono";
import { ArtifactSummarySchema } from "@ownbot/contracts";
import { RequestError } from "../http/errors.ts";
import type { createArtifactService } from "../services/artifacts.ts";

function artifactId(raw: string): string {
  const id = ArtifactSummarySchema.shape.id.safeParse(raw);
  if (!id.success) throw new RequestError("not_found");
  return id.data.toLowerCase();
}

export function artifactRoutes(service: ReturnType<typeof createArtifactService>): Hono {
  return new Hono()
    .get("/:id", async (c) => c.json(await service.summary(c.get("actorId"), artifactId(c.req.param("id")))))
    .get("/:id/content", (c) => {
      const mode = c.req.query("preview") === "1" ? "preview" : c.req.query("inline") === "1" ? "inline" : "download";
      return service.content(c.get("actorId"), artifactId(c.req.param("id")), mode);
    });
}
