import { z } from "zod";

export const RunScopeSchema = z.object({ userId: z.string().uuid(), threadId: z.string().uuid(), runId: z.string().uuid() }).strict();
export type RunScope = z.infer<typeof RunScopeSchema>;
export const RunLeaseSchema = RunScopeSchema.extend({ owner: z.string().uuid(), fence: z.number().int().min(1).max(2_147_483_647) }).strict();
export type RunLease = z.infer<typeof RunLeaseSchema>;
