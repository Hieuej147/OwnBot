import type { GatewaySignInCommand } from "@ownbot/contracts";
import { createDb } from "@ownbot/db";
import { createAccountStore } from "./account-store.ts";
import { createGatewaySignIn } from "./gateway-sign-in.ts";

process.once("message", async (message: {
  url: string;
  settings: { deployment: string; key: string };
  source: NodeJS.ProcessEnv;
  start: GatewaySignInCommand;
}) => {
  const { db } = createDb(message.url);
  const store = createAccountStore(db, message.settings, message.source)!;
  const signIn = createGatewaySignIn(store, {
    fetchUpstream: async (url) => {
      if (String(url).endsWith("/usercode")) {
        return Response.json({ user_code: "FIXTURE-CRASH", device_auth_id: "fixture-device-secret", interval: 1 });
      }
      process.send!("polling");
      return new Promise<Response>(() => {});
    },
  });
  process.send!(await signIn.execute(message.start));
  process.once("message", (poll: GatewaySignInCommand) => { void signIn.execute(poll); });
});
