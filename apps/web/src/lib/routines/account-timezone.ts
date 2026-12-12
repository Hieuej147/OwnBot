import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { localTimezone, queryKeys } from "@ownbot/client-core";
import { adoptAccountTimezone, getAccountTimezone, setAccountTimezone } from "../../api/routines";

export function adoptBrowserTimezone() {
  return adoptAccountTimezone(localTimezone());
}

/** The account's time zone (rakazo): a routine without its own runs in it. */
export function useAccountTimezone() {
  return useQuery({ queryKey: queryKeys.accountTimezone, queryFn: getAccountTimezone });
}

export function useSetAccountTimezone() {
  const client = useQueryClient();
  return useMutation({ mutationFn: setAccountTimezone, onSuccess: (timezone) => client.setQueryData(queryKeys.accountTimezone, timezone) });
}
