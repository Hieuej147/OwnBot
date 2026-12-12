import { describe, expect, test } from "vitest";
import { adminPath, auditUrl, adminSections, botChatPath, botPath, botSections, botSettingsRedirect, chatPath, groupPath, legacyRedirect, newChatPath, readAuditFilters, readShellUrl, settingsPath, settingsSections } from "./routes";

const read = (url: string) => { const parsed = new URL(url, "https://ownbot.local"); return readShellUrl(parsed.pathname, parsed.search); };

describe("shell URLs", () => {
  test("audit filters round-trip on the settings and admin Audit pages", () => {
    const filters = { botId: "bot", threadId: "thread", runId: "run", outcome: "failed" as const, tool: "mcp:read + write", view: "blocked" as const, initiator: "routine" as const, from: "2026-01-01", to: "2026-01-31" };
    const url = new URL(auditUrl(filters), "https://ownbot.local");
    expect(url.pathname).toBe("/settings/audit");
    expect(readAuditFilters(url.search)).toEqual(filters);
    expect(readAuditFilters("?outcome=unknown&view=nope&initiator=x")).toEqual({});
    expect(auditUrl({ view: "everything" })).toBe("/settings/audit");
    // Only the admin trail filters by person; the personal trail drops it.
    expect(auditUrl({ userId: "u" })).toBe("/settings/audit");
    const admin = new URL(auditUrl({ userId: "u", view: "trial" }, "everyone"), "https://ownbot.local");
    expect(admin.pathname).toBe("/settings/host/audit");
    expect(readAuditFilters(admin.search)).toEqual({ userId: "u", view: "trial" });
  });
  test("chat URLs: / and /b/<bot> open a main chat, /c/new starts a new chat, /c/<id> opens a stored one", () => {
    expect(read("/").chat).toEqual({ kind: "main" });
    expect(read(botChatPath("bot / name")).chat).toEqual({ kind: "main", botId: "bot / name" });
    expect(botChatPath("a/b")).toBe("/b/a%2Fb");
    expect(read("/b/%E0%A4%A").chat).toBeNull();
    expect(read("/b/a/b").chat).toBeNull();
    expect(read(newChatPath()).chat).toEqual({ kind: "new" });
    expect(read(newChatPath("bot / name")).chat).toEqual({ kind: "new", botId: "bot / name" });
    expect(read("/c/new").chat).toEqual({ kind: "new" });
    expect(read(chatPath("thread-1")).chat).toEqual({ kind: "thread", threadId: "thread-1" });
    expect(chatPath("a/b")).toBe("/c/a%2Fb");
    expect(read("/c/%E0%A4%A").chat).toBeNull();
    expect(read("/c/a/b").chat).toBeNull();
    expect(read("/settings").chat).toBeNull();
  });
  test("bot URLs: the roster, a profile, every section and a routine deep link", () => {
    expect(read("/bots").bots).toEqual({ kind: "roster" });
    expect(read(botPath("b / c")).bots).toEqual({ kind: "bot", botId: "b / c", section: null });
    for (const section of botSections) expect(read(botPath("b", section)).bots).toEqual({ kind: "bot", botId: "b", section });
    expect(read(botPath("b", "routines", "r 1")).bots).toEqual({ kind: "bot", botId: "b", section: "routines", routine: "r 1" });
    expect(read("/bots/b/general?routine=r").bots).toEqual({ kind: "bot", botId: "b", section: "general" });
    expect(read("/bots/b/unknown").bots).toBeNull();
    expect(read("/bots/b/general/x").bots).toBeNull();
    expect(read("/").bots).toBeNull();
  });
  test("group URLs: the list and one group round-trip; other shapes are not group pages", () => {
    expect(read(groupPath()).groups).toEqual({ kind: "list" });
    expect(read("/groups/").groups).toEqual({ kind: "list" });
    expect(read(groupPath("a / b")).groups).toEqual({ kind: "group", channelId: "a / b" });
    expect(read("/groups/a/b").groups).toBeNull();
    expect(read("/groups/%E0%A4%A").groups).toBeNull();
    expect(read("/").groups).toBeNull();
    expect(read(groupPath("g")).chat).toBeNull();
    expect(legacyRedirect("/groups/g", "")).toBeNull();
  });
  test("settings and admin URLs: every page round-trips, unknown ones are not pages", () => {
    for (const section of settingsSections) expect(read(settingsPath(section)).settings).toBe(section);
    expect(settingsPath()).toBe("/settings");
    expect(read("/settings/general").settings).toBeNull();
    expect(read("/settings/memory").settings).toBeNull();
    for (const section of adminSections) expect(read(adminPath(section)).admin).toBe(section);
    expect(read("/admin/nope").admin).toBeNull();
    expect(read("/admin").admin).toBeNull();
  });
  test("an old bot-settings link names the bot settings page of its bot", () => {
    expect(botSettingsRedirect("?bot-settings=routines&routine=r", "b")).toBe("/bots/b/routines?routine=r");
    expect(botSettingsRedirect("?bot-settings=nope&routine=r", "b")).toBe("/bots/b/general");
    expect(botSettingsRedirect("?settings=secrets", "b")).toBeNull();
  });
  test("legacy links redirect once to the chat, bot, settings and admin URLs", () => {
    expect(legacyRedirect("/", "?bot=b&thread=t")).toBe("/c/t");
    expect(legacyRedirect("/", "?view=usage&bot=b&thread=t")).toBe("/settings/providers#api-remote-agent-usage");
    expect(legacyRedirect("/", "?thread=t")).toBe("/c/t");
    expect(legacyRedirect("/", "?bot=b")).toBe("/c/new?bot=b");
    expect(legacyRedirect("/app/b", "?thread=t")).toBe("/c/t");
    expect(legacyRedirect("/app/b%20c", "?bot-settings=routines&routine=r")).toBe("/bots/b%20c/routines?routine=r");
    expect(legacyRedirect("/", "?bot=b&bot-settings=sandbox")).toBe("/bots/b/sandbox");
    expect(legacyRedirect("/c/new", "?bot=b&bot-settings=messaging")).toBe("/bots/b/messaging");
    // A thread link keeps its bot-settings for the chat page, which knows the thread's bot.
    expect(legacyRedirect("/app/b", "?thread=t&bot-settings=routines&routine=r")).toBe("/c/t?bot-settings=routines&routine=r");
    expect(legacyRedirect("/app", "")).toBe("/");
    expect(legacyRedirect("/app/%E0%A4%A", "")).toBe("/");
    // The account overlay became pages: ?settings= on any page opens that page.
    expect(legacyRedirect("/c/t", "?settings=secrets")).toBe("/settings/secrets");
    expect(legacyRedirect("/bots/b/connections", "?settings=connections")).toBe("/settings/connections");
    expect(legacyRedirect("/", "?settings=general")).toBe("/settings");
    expect(legacyRedirect("/", "?settings=nope")).toBe("/settings");
    expect(legacyRedirect("/usage", "")).toBe("/settings/providers#api-remote-agent-usage");
    expect(legacyRedirect("/settings/usage/", "")).toBe("/settings/providers#api-remote-agent-usage");
    expect(legacyRedirect("/c/t", "?settings=usage")).toBe("/settings/providers#api-remote-agent-usage");
    expect(legacyRedirect("/activity", "?outcome=failed")).toBe("/settings/audit?outcome=failed");
    expect(legacyRedirect("/settings/activity", "?view=blocked")).toBe("/settings/audit?view=blocked");
    expect(legacyRedirect("/notifications/", "")).toBe("/settings/notifications");
    expect(legacyRedirect("/admin", "")).toBe("/settings/host/people");
    expect(legacyRedirect("/admin/audit/", "?userId=member")).toBe("/settings/host/audit?userId=member");
    // Already current: no redirect, so nothing loops.
    for (const [pathname, search] of [["/", ""], ["/c/new", "?bot=b"], ["/c/t", ""], ["/bots/b/general", ""], ["/settings/providers", ""], ["/settings/host/people", ""], ["/application", ""]] as const) {
      expect(legacyRedirect(pathname, search), pathname + search).toBeNull();
    }
  });
});
