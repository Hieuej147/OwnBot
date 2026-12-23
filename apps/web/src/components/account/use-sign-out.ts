import { queryKeys } from "@ownbot/client-core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { reloadPage } from "../../app/routes";
import { getAuthConfig, signOut } from "../../lib/auth/queries";

export function useSignOut(reload = reloadPage) {
  const config = useQuery({ queryKey: queryKeys.authConfig, queryFn: getAuthConfig, retry: false, staleTime: Infinity });
  const [leaving, setLeaving] = useState(false);

  function signOutAndReload() {
    setLeaving(true);
    void signOut().then(reload, reload);
  }

  return { config: config.data, leaving, signOutAndReload };
}
