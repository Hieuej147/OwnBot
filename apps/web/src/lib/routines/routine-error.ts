import { routineProblem } from "@ownbot/client-core";
import { ApiError } from "../../api/client";

export function routineError(error: unknown): string {
  const body = error instanceof ApiError ? error.body as { error?: string; reason?: string } | null : null;
  return routineProblem(body?.error, body?.reason);
}
