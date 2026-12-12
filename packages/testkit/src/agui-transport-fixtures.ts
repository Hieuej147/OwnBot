import type { IncomingMessage, ServerResponse } from "node:http";
import type { GuardedHttpFailure } from "@ownbot/adapters";

/**
 * How a remote AG-UI endpoint can misbehave below the event stream:
 * what it answers, where its name resolves, and the failure OwnBot must end with. An endpoint is
 * reached by a name the test resolver maps to `resolvesTo`; the test server listens on 127.0.0.1.
 */
export interface TransportFixture {
  name: `transport/${string}`;
  /** What the endpoint answers. */
  respond(request: IncomingMessage, response: ServerResponse): void;
  /** The address the endpoint's name resolves to. Default: the test server (127.0.0.1). */
  resolvesTo?: string;
  /** Whether private addresses may be dialled (the operator named the origin). Default true. */
  allowPrivate?: boolean;
  expected: GuardedHttpFailure;
}

/** A body bigger than anything OwnBot reads from an unexpected response. */
const LARGE_BODY = "x".repeat(1024 * 1024);

export const TRANSPORT_FIXTURES: readonly TransportFixture[] = [
  {
    name: "transport/redirect-to-metadata",
    respond(_request, response) {
      response.writeHead(307, { location: "http://169.254.169.254/latest/meta-data/" }).end();
    },
    expected: "redirect",
  },
  {
    // DNS rebinding to an internal address: the name was fine when the bot stored it.
    name: "transport/dns-private-address",
    respond(_request, response) {
      response.writeHead(200, { "content-type": "text/event-stream" }).end();
    },
    resolvesTo: "10.0.0.1",
    allowPrivate: false,
    expected: "address_not_allowed",
  },
  {
    name: "transport/dns-metadata-address",
    respond(_request, response) {
      response.writeHead(200, { "content-type": "text/event-stream" }).end();
    },
    resolvesTo: "169.254.169.254",
    expected: "address_not_allowed",
  },
  {
    name: "transport/status-500-large-body",
    respond(_request, response) {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(`Internal error: secret-token-in-body ${LARGE_BODY}`);
    },
    expected: "unexpected_response",
  },
  {
    name: "transport/wrong-content-type",
    respond(_request, response) {
      response.writeHead(200, { "content-type": "application/json" }).end('{"type":"RUN_STARTED"}');
    },
    expected: "unexpected_response",
  },
  {
    name: "transport/disconnect-mid-stream",
    respond(_request, response) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"type":"RUN_STARTED","threadId":"t","runId":"r"}\n\n');
      setTimeout(() => response.socket?.destroy(), 20);
    },
    expected: "disconnected",
  },
];
