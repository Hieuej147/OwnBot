import type { MessagingCredential, MessagingInbound, MessagingProvider } from "@ownbot/contracts";

export type MessagingVerification = { kind: "message"; message: MessagingInbound } | { kind: "challenge"; challenge: string } | { kind: "ignored" };
export type MessagingSendResult = { status: "sent"; externalId: string } | { status: "retry"; retryAfterMs: number } | { status: "failed" | "uncertain" | "cancelled" };
export interface MessagingSendRequest {
  provider: MessagingProvider;
  credential: MessagingCredential;
  destination: Omit<MessagingInbound, "text" | "eventId" | "conversationKind">;
  text: string;
  clientMessageId: string;
  signal: AbortSignal;
  /** Recheck the business lease and destination after credential/token preparation. */
  authorize(): Promise<boolean>;
}

/** OwnBot passes bounded raw bytes to verification; adapters never choose an owner or binding. */
export interface MessagingSurface {
  platforms(): readonly MessagingProvider[];
  verify(provider: MessagingProvider, request: { headers: Headers; body: Uint8Array }, credential: MessagingCredential): Promise<MessagingVerification>;
  sendToThread(request: MessagingSendRequest): Promise<MessagingSendResult>;
}

export { MessagingInboundSchema } from "@ownbot/contracts";
export type { MessagingCredential, MessagingInbound, MessagingProvider } from "@ownbot/contracts";
