import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** The owner and bot scope stamped on a deployment's private computer resources. */
export function computerOwnerKey(deployment: string, userId: string, botId: string): string {
  return createHash("sha256").update(`ownbot.owner.v1|${deployment}|${userId}|${botId.toLowerCase()}`).digest("hex");
}

/** The owner-scoped Team workspace shared by eligible bots in a deployment. */
export function teamComputerKey(deployment: string, userId: string): string {
  return createHash("sha256").update(`ownbot.team-computer.v1|${deployment}|${userId}`).digest("hex");
}

/** Binds the signed request to one narrow supervisor route, body and short admission window. */
export function signSupervisorRequest(key: string, path: string, body: string, issuedAt = Date.now()) {
  const mac = createHmac("sha256", key).update(`ownbot.supervisor.v1\n${issuedAt}\n${path}\n${body}`).digest("hex");
  return `${issuedAt}.${mac}`;
}

export function verifySupervisorRequest(key: string, path: string, body: string, signature: string | undefined) {
  if (!signature || !/^\d{13}\.[a-f0-9]{64}$/.test(signature)) return false;
  const issuedAt = Number(signature.slice(0, 13));
  const age = Date.now() - issuedAt;
  return age >= -5_000 && age <= 30_000 &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(signSupervisorRequest(key, path, body, issuedAt)));
}
