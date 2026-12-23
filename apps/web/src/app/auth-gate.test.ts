import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, createElement } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";
import { queryKeys } from "@ownbot/client-core";
import { MOBILE_SIGN_IN_PAGE, MOBILE_SIGN_IN_RETURN } from "@ownbot/contracts";
import { alerts, button, click, field, mount, settled, submit, type, type Mounted } from "../components/bots/connectors/test-dom";
import { ONE_SHOT_MS } from "../lib/avatar/avatar-motion";
import { getMe } from "../lib/auth/queries";
import AuthGate from "./auth-gate";
import { reloadPage, replaceBrowserLocation } from "./routes";

vi.mock("./routes", async (importOriginal) => ({
  ...await importOriginal<typeof import("./routes")>(),
  reloadPage: vi.fn(),
  replaceBrowserLocation: vi.fn(),
}));

/**
 * The web app shows the sign-in page without a session, starts
 * a provider sign-in through better-auth, shows the app with one, goes back to sign-in on any later
 * 401, and never names the user itself.
 */

notifyManager.setScheduler(queueMicrotask);
const ME = { user: { id: "11111111-1111-4111-8111-111111111111", email: "a@example.com", name: null, role: "member" } };
let answers: Record<string, { status: number; body: unknown }>;
const heldRequests = new Map<string, Promise<void>>();
const fetchMock = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
  const path = String(url);
  const held = heldRequests.get(path);
  if (held) {
    heldRequests.delete(path);
    await held;
  }
  const answer = answers[path];
  if (!answer) throw new Error(`Unexpected request: ${url}`);
  return { ok: answer.status < 300, status: answer.status, json: async () => answer.body } as Response;
});
let mounted: Mounted | undefined;
let client: QueryClient;
const navigate = vi.fn();

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  });
  vi.stubGlobal("fetch", fetchMock);
  answers = {
    "/api/auth-config": { status: 200, body: { mode: "providers", providers: [{ id: "google", name: "Google" }, { id: "oidc", name: "Company SSO" }] } },
    "/api/auth/sign-in/social": { status: 200, body: { url: "https://accounts.example/authorize?state=s", redirect: true } },
  };
});
afterEach(async () => {
  mounted?.unmount();
  mounted = undefined;
  await settled(() => {});
  client?.clear();
  heldRequests.clear();
  fetchMock.mockClear();
  navigate.mockClear();
  vi.mocked(reloadPage).mockClear();
  vi.mocked(replaceBrowserLocation).mockClear();
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(window, "matchMedia");
  vi.unstubAllGlobals();
});

async function show() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await mount(createElement(QueryClientProvider, { client }, createElement(AuthGate, { navigate, children: createElement("p", null, "The app") })));
  return document.body;
}

function holdRequest(path: string) {
  let resume!: () => void;
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  heldRequests.set(path, held);
  return resume;
}

function motion(page: HTMLElement) {
  return page.querySelector("[data-motion]")?.getAttribute("data-motion");
}

function statuses(page: HTMLElement) {
  return [...page.querySelectorAll('[role="status"]')].map((node) => node.textContent);
}

test("desktop requests native session renewal when a protected page returns 401", async () => {
  Object.defineProperty(window, "__OWNBOT_DESKTOP__", { configurable: true, value: true });
  try {
    window.history.replaceState(null, "", "/c/new");
    answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
    const page = await show();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith("/sign-in"));
    expect(statuses(page)).toContain("Restoring your session…");
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/auth-config")).toBe(false);
  } finally {
    Reflect.deleteProperty(window, "__OWNBOT_DESKTOP__");
  }
});

test("the opening card checks the session with a decorative Hatch avatar", async () => {
  answers["/api/me"] = { status: 200, body: ME };
  const finishSessionCheck = holdRequest("/api/me");
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("Opening OwnBot");
  expect(statuses(page)).toContain("Checking your session…");
  expect(page.querySelector("button")).toBeNull();
  expect(motion(page)).toBe("hatch");
  expect(page.querySelector('[data-motion][aria-hidden="true"] svg')).not.toBeNull();

  await settled(finishSessionCheck);
  expect(page.textContent).toContain("The app");
  expect(motion(page)).toBeUndefined();
});

test("the sign-in avatar settles to Idle once the entrance finishes", async () => {
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const opening = show();
    await vi.advanceTimersByTimeAsync(0);
    const page = await opening;
    expect(page.querySelector("h1")?.textContent).toBe("Sign in to OwnBot");
    expect(motion(page)).toBe("hatch");

    await act(async () => { vi.advanceTimersByTime(ONE_SHOT_MS.hatch); });
    expect(motion(page)).toBe("idle");
    expect(button(page, "Continue with Google").disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("no session: the sign-in page lists the deployment's providers, and a click starts that provider's sign-in", async () => {
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("Sign in to OwnBot");
  expect([...page.querySelectorAll("button")].map((control) => control.textContent)).toEqual([
    "Continue with Google", "Continue with Company SSO",
  ]);
  expect(page.querySelector("footer")?.textContent).toContain("Ask the host owner for an invitation");
  expect(page.textContent).not.toContain("The app");
  expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain("/api/me/timezone/adopt");
  const finishSignIn = holdRequest("/api/auth/sign-in/social");
  await click(button(page, "Continue with Company SSO"));
  expect(motion(page)).toBe("waiting");
  expect(statuses(page)).toContain("Redirecting to your sign-in provider…");
  expect(button(page, "Redirecting…").disabled).toBe(true);
  expect(button(page, "Continue with Google").disabled).toBe(true);
  expect(navigate).not.toHaveBeenCalled();

  await settled(finishSignIn);
  const start = fetchMock.mock.calls.find(([url]) => String(url) === "/api/auth/sign-in/social")!;
  expect(start[1]).toMatchObject({ method: "POST", credentials: "same-origin" });
  expect(JSON.parse(String(start[1]!.body))).toMatchObject({ provider: "oidc", callbackURL: "http://localhost/" });
  expect(navigate).toHaveBeenCalledWith("https://accounts.example/authorize?state=s");
});

const flowId = "11111111-1111-4111-8111-111111111112";
const mobileSignInPage = `${MOBILE_SIGN_IN_PAGE}#flow=${flowId}`;
const mobileRequest = "/api/me/devices/sign-in/request";
const mobileDecision = "/api/me/devices/sign-in/decision";

test("signing in with the provider returns the browser to the same device approval", async () => {
  window.history.replaceState(null, "", mobileSignInPage);
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  const page = await show();
  await click(button(page, "Continue with Google"));
  const request = fetchMock.mock.calls.find(([url]) => url === "/api/auth/sign-in/social")?.[1];
  expect(JSON.parse(String(request?.body))).toMatchObject({
    callbackURL: `http://localhost${mobileSignInPage}`,
  });
  expect(fetchMock.mock.calls.some(([url]) => url === mobileRequest)).toBe(false);
});

test.each([
  { buttonName: "Allow", decision: "allow", heading: "Device approved" },
  { buttonName: "Cancel", decision: "cancel", heading: "Sign-in cancelled" },
])("renders the device name as plain text and returns to the app after $buttonName", async ({ buttonName, decision, heading }) => {
  const name = '<img src=x onerror="alert(1)"> 📱';
  const code = `${flowId}.${"c".repeat(43)}`;
  window.history.replaceState(null, "", mobileSignInPage);
  answers["/api/me"] = { status: 200, body: ME };
  answers[mobileRequest] = { status: 200, body: { name } };
  answers[mobileDecision] = { status: 200, body: { code } };
  const page = await show();
  expect(page.querySelector("bdi")?.textContent).toBe(name);
  expect(page.querySelector("bdi img")).toBeNull();
  expect(fetchMock.mock.calls.some(([url]) => url === mobileDecision)).toBe(false);

  await click(button(page, buttonName));
  const request = fetchMock.mock.calls.find(([url]) => url === mobileDecision)?.[1];
  expect(JSON.parse(String(request?.body))).toEqual({ flowId, decision });
  expect(page.querySelector("h1")?.textContent).toBe(heading);
  const returned = `${MOBILE_SIGN_IN_RETURN}?code=${code}`;
  expect(navigate).toHaveBeenCalledWith(returned);
  expect(page.querySelector("a")?.getAttribute("href")).toBe(returned);
});

test.each(["before opening", "while deciding"])("an approval request that expires %s asks the person to restart", async (when) => {
  window.history.replaceState(null, "", mobileSignInPage);
  answers["/api/me"] = { status: 200, body: ME };
  const expired = { status: 404, body: { error: "not_found" } };
  answers[mobileRequest] = when === "before opening" ? expired : { status: 200, body: { name: "My phone" } };
  answers[mobileDecision] = expired;
  const page = await show();
  if (when === "while deciding") await click(button(page, "Allow"));
  expect(alerts(page)).toContain("This request has expired or is no longer available. Start again in the OwnBot app.");
  expect(page.querySelector("button")).toBeNull();
  expect(navigate).not.toHaveBeenCalled();
});

test("a provider request failure is announced and a retry returns the avatar to Waiting", async () => {
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  answers["/api/auth/sign-in/social"] = { status: 503, body: { error: "unavailable" } };
  const page = await show();
  await click(button(page, "Continue with Google"));
  expect(motion(page)).toBe("failed");
  expect(alerts(page)).toContain("The sign-in could not start. Try again.");

  const finishRetry = holdRequest("/api/auth/sign-in/social");
  await click(button(page, "Continue with Google"));
  expect(motion(page)).toBe("waiting");
  expect(alerts(page)).toEqual([]);
  await settled(finishRetry);
});

test("sign-in options announce loading and recover to Idle after a configuration error", async () => {
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  const configured = answers["/api/auth-config"]!;
  answers["/api/auth-config"] = { status: 503, body: { error: "unavailable" } };
  const finishLoading = holdRequest("/api/auth-config");
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("Sign in to OwnBot");
  expect(statuses(page)).toContain("Loading sign-in options…");
  expect(page.querySelector("button")).toBeNull();
  expect(motion(page)).toBe("hatch");

  await settled(finishLoading);
  expect(alerts(page)).toContain("Could not load sign-in options.");
  expect(motion(page)).toBe("failed");

  answers["/api/auth-config"] = configured;
  const finishRetry = holdRequest("/api/auth-config");
  await click(button(page, "Try again"));
  expect(statuses(page)).toContain("Loading sign-in options…");
  expect(motion(page)).toBe("idle");
  await settled(finishRetry);
  expect(button(page, "Continue with Google").disabled).toBe(false);
  expect(motion(page)).toBe("idle");
});

test("no configured providers leaves the Failed avatar and an explanation", async () => {
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  answers["/api/auth-config"] = { status: 200, body: { mode: "providers", providers: [] } };
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("Sign in to OwnBot");
  expect(alerts(page)).toContain("This host has no sign-in provider configured.");
  expect(page.querySelector("button")).toBeNull();
  expect(motion(page)).toBe("failed");
});

test("an unavailable host shows a Failed avatar and a page reload action", async () => {
  answers["/api/me"] = { status: 503, body: { error: "unavailable" } };
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("OwnBot is unavailable");
  expect(alerts(page)).toContain("OwnBot could not be reached.");
  expect(motion(page)).toBe("failed");
  await click(button(page, "Try again"));
  expect(reloadPage).toHaveBeenCalledOnce();
});

test("a session shows the app; a later 401 anywhere brings the sign-in page back; no request names the user", async () => {
  answers["/api/me"] = { status: 200, body: ME };
  const page = await show();
  expect(page.textContent).toContain("The app");
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  await settled(async () => { await getMe().catch(() => {}); });
  expect(page.textContent).toContain("Sign in to OwnBot");
  for (const [, init] of fetchMock.mock.calls) {
    expect(new Headers(init?.headers).has("x-user-id")).toBe(false);
    expect(init?.credentials).toBe("same-origin");
  }
});

test("change events open only after sign-in and close when the session ends", async () => {
  const close = vi.fn();
  const open = vi.fn();
  vi.stubGlobal("EventSource", class extends EventTarget {
    readonly close = close;

    constructor(url: string, options: EventSourceInit) {
      super();
      open(url, options);
    }
  });

  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  const page = await show();
  expect(page.textContent).toContain("Sign in to OwnBot");
  expect(open).not.toHaveBeenCalled();

  answers["/api/me"] = { status: 200, body: ME };
  await settled(() => { void client.invalidateQueries({ queryKey: queryKeys.me }); });
  expect(page.textContent).toContain("The app");
  expect(open).toHaveBeenCalledExactlyOnceWith("/api/events", { withCredentials: true });

  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  await settled(() => { void getMe().catch(() => {}); });
  expect(page.textContent).toContain("Sign in to OwnBot");
  expect(close).toHaveBeenCalledOnce();
});

test("the first authenticated load adopts this browser's time zone", async () => {
  const resolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions;
  const browserZone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...resolvedOptions.call(this), timeZone: "Asia/Ho_Chi_Minh" };
  });
  try {
    answers["/api/me"] = { status: 200, body: { ...ME, timezone: null } };
    answers["/api/me/timezone/adopt"] = { status: 200, body: { timezone: "Asia/Ho_Chi_Minh" } };
    const page = await show();
    expect(page.textContent).toContain("The app");
    const adoptions = fetchMock.mock.calls.filter(([url]) => url === "/api/me/timezone/adopt");
    expect(adoptions).toHaveLength(1);
    expect(adoptions[0]?.[1]).toMatchObject({ method: "POST", body: '{"timezone":"Asia/Ho_Chi_Minh"}' });
  } finally {
    browserZone.mockRestore();
  }
});

test("an explicit UTC preference skips browser time zone adoption", async () => {
  answers["/api/me"] = { status: 200, body: { ...ME, timezone: "UTC" } };
  const page = await show();
  expect(page.textContent).toContain("The app");
  expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain("/api/me/timezone/adopt");
});

test("an unavailable time zone adoption endpoint still opens the app", async () => {
  answers["/api/me"] = { status: 200, body: { ...ME, timezone: null } };
  answers["/api/me/timezone/adopt"] = { status: 503, body: { error: "unavailable" } };
  const page = await show();
  expect(page.textContent).toContain("The app");
  expect(fetchMock.mock.calls.map(([url]) => url)).toContain("/api/me/timezone/adopt");
});

test("a refused sign-in comes back with ?error=: the page says so", async () => {
  window.history.replaceState(null, "", "/?error=signup_disabled");
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("Sign in to OwnBot");
  expect(alerts(page)[0]).toContain("That sign-in was not accepted");
  expect(motion(page)).toBe("failed");
  expect(button(page, "Continue with Google").disabled).toBe(false);
});

test("an invited visitor is asked to sign in with the account that received the link", async () => {
  window.history.replaceState(null, "", `/#invite=${"z".repeat(43)}`);
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("Join this OwnBot host");
  expect(page.textContent).toContain("Sign in with the email address that received the invitation.");
  expect(page.querySelector("footer")).toBeNull();
  expect(button(page, "Continue with Google").disabled).toBe(false);
  expect(motion(page)).toBe("hatch");
});

test("an invited visitor sees the join sign-in and keeps the link when retrying after a refusal", async () => {
  const invite = `#invite=${"z".repeat(43)}`;
  window.history.replaceState(null, "", `/?error=invitation_required&error_description=denied${invite}`);
  answers["/api/me"] = { status: 401, body: { error: "unauthorized" } };
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("Join this OwnBot host");
  expect(alerts(page)[0]).toContain("This account needs an invitation");
  expect(motion(page)).toBe("failed");
  await click(button(page, "Continue with Google"));
  expect(motion(page)).toBe("waiting");
  const start = fetchMock.mock.calls.find(([url]) => String(url) === "/api/auth/sign-in/social")!;
  const destination = `http://localhost/${invite}`;
  expect(JSON.parse(String(start[1]?.body))).toEqual({ provider: "google", callbackURL: destination, errorCallbackURL: destination });
});

test("an invited session submits the code from its link and can correct a refused code", async () => {
  const code = "z".repeat(43);
  window.history.replaceState(null, "", `/#invite=${code}`);
  answers["/api/me"] = { status: 403, body: { error: "forbidden" } };
  answers["/api/invitations/accept"] = { status: 404, body: { error: "not_found" } };
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("Accept invitation");
  expect(page.querySelector("input")).toBeNull();
  expect(button(page, "Join host").disabled).toBe(false);
  expect(motion(page)).toBe("hatch");

  const finishAccept = holdRequest("/api/invitations/accept");
  await submit(page);
  expect(motion(page)).toBe("waiting");
  expect(statuses(page)).toContain("Joining this host…");
  expect(button(page, "Joining…").disabled).toBe(true);
  expect(replaceBrowserLocation).not.toHaveBeenCalled();

  await settled(finishAccept);
  const accept = fetchMock.mock.calls.find(([url]) => String(url) === "/api/invitations/accept")!;
  expect(JSON.parse(String(accept[1]?.body))).toEqual({ code });
  expect(alerts(page)[0]).toContain("This invitation is unavailable for your account");
  expect(field(page, "Invitation code").value).toBe(code);
  expect(motion(page)).toBe("failed");

  const corrected = "y".repeat(43);
  await type(field(page, "Invitation code"), corrected);
  answers["/api/invitations/accept"] = { status: 204, body: null };
  const finishRetry = holdRequest("/api/invitations/accept");
  await submit(page);
  expect(motion(page)).toBe("waiting");
  expect(replaceBrowserLocation).not.toHaveBeenCalled();
  await settled(finishRetry);
  expect(fetchMock).toHaveBeenLastCalledWith("/api/invitations/accept", expect.objectContaining({
    method: "POST", credentials: "same-origin", body: JSON.stringify({ code: corrected }),
  }));
  expect(replaceBrowserLocation).toHaveBeenCalledExactlyOnceWith("/");
});

test("an invalid invitation code shows a Failed avatar without sending an acceptance request", async () => {
  answers["/api/me"] = { status: 403, body: { error: "forbidden" } };
  const page = await show();
  expect(page.querySelector("h1")?.textContent).toBe("Accept invitation");
  expect(field(page, "Invitation code").value).toBe("");
  await type(field(page, "Invitation code"), "too-short");
  await submit(page);
  expect(alerts(page)).toContain("Enter the invitation code from your invite link.");
  expect(button(page, "Join host").disabled).toBe(false);
  expect(motion(page)).toBe("failed");
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/me"]);
});
