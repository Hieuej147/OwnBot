import { fetch } from "expo/fetch";
import type { HostRequest } from "./host";

/** The one network transport of the app. Every request still goes through `createHostRequest`. */
export const hostTransport: HostRequest = fetch;
