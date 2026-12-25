// Adapted from Rakazo (apps/web/src/pages/integrations/IntegrationCallback.tsx), Apache-2.0. Modified by OwnBot contributors.
import { useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import { integrationConnected, settingsPath } from "../app/routes";

/**
 * Where a connector's callback ends, in the tab the connect flow opened. The server has already
 * finished the connection; the tab that started it refreshes when it regains focus.
 */
export default function IntegrationCallbackPage() {
  const connected = integrationConnected(useLocation().search);
  useEffect(() => {
    if (connected) window.close();
  }, [connected]);
  return <main className="grid min-h-dvh place-content-center gap-4 p-6 text-center">
    {connected
      ? <p className="text-muted-foreground">You can close this window.</p>
      : <>
        <p role="alert" className="text-lg font-semibold">Could not connect. Close this window and try again.</p>
        <Link className="underline" to={settingsPath("connections")}>Back to Connections</Link>
      </>}
  </main>;
}
