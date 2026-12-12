async (page) => {
  const botId = "33333333-3333-4333-8333-333333333333";
  const date = "2026-11-12T00:00:00.000Z";
  const makeRule = (id, host) => ({ id, label: "", createdAt: date, match: { tools: ["fetch_url"], hosts: [host] } });
  const initial = [makeRule("11111111-1111-4111-8111-111111111111", "a.example"), makeRule("22222222-2222-4222-8222-222222222222", "b.example")];
  let rules;
  let failRead = false;
  let failDelete = false;
  let releaseDelete;
  const deletedIds = [];
  const globalRules = [{ id: "44444444-4444-4444-8444-444444444444", label: "", createdAt: date, botId: null, effect: "ask", match: { tools: ["fetch_url"], hosts: ["global.example"], initiators: ["routine"] } }];
  const check = (value, message) => { if (!value) throw new Error(message); };
  await page.unrouteAll({ behavior: "wait" });
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path.includes("/policy-rules")) {
      if (request.method() === "DELETE") {
        const id = path.split("/").at(-1);
        deletedIds.push(id);
        if (failDelete) return json({ error: "SECRET_ERROR" }, 500);
        await new Promise((resolve) => { releaseDelete = resolve; });
        if (!rules.some((rule) => rule.id === id)) return json({ error: "not_found" }, 404);
        rules = rules.filter((rule) => rule.id !== id);
        return route.fulfill({ status: 204 });
      }
      return failRead ? json({ error: "SECRET_ERROR" }, 500) : json({ rules, globalRules });
    }
    if (path === "/api/me") return json({ user: { id: botId, email: "fixture@example.test", name: "Fixture", role: "user" } });
    if (path === "/api/bots") return json({ bots: [{ id: botId, name: "Permissions fixture", description: "", instructions: "", color: "#336699", avatar: null, modelId: null, thinkingLevel: null, reasoningDisplay: "off", runtime: { kind: "cli", provider: null }, isDefault: true, pinned: false, position: 0, archivedAt: null, createdAt: date, updatedAt: date, lastActivityAt: null, lastMessagePreview: null, pendingApprovals: 0 }] });
    if (path === "/api/threads") return json({ threads: [], nextCursor: null });
    if (path === "/api/notifications") return json({ notifications: [], nextCursor: null, unread: 0 });
    return json({});
  });
  const results = [];
  for (const width of [1400, 390]) {
    for (const theme of ["light", "dark"]) {
      rules = initial.map((rule) => ({ ...rule }));
      failRead = false;
      failDelete = false;
      releaseDelete = undefined;
      await page.setViewportSize({ width, height: 1000 });
      await page.goto("http://127.0.0.1:5173/bots/" + botId + "/permissions");
      await page.evaluate((theme) => { localStorage.setItem("ownbot-theme", theme); document.documentElement.classList.toggle("dark", theme === "dark"); }, theme);
      const own = page.getByRole("region", { name: "Always allow", exact: true });
      const inherited = page.getByRole("region", { name: "Global defaults", exact: true });
      await own.getByText("Hosts: a.example", { exact: true }).waitFor();
      await own.getByText("Hosts: b.example", { exact: true }).waitFor();
      check(await inherited.getByRole("button").count() === 0, "Inherited permissions must be read-only");
      check((await inherited.innerText()).includes("Ask for approval"), "Readable default effect");
      check((await inherited.innerText()).includes("All your bots"), "Global ownership scope");
      check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "No horizontal viewport overflow");
      const revoke = own.getByRole("button", { name: "Revoke fetch_url · Hosts: b.example", exact: true });
      failDelete = true;
      await revoke.click();
      await page.getByRole("alert").filter({ hasText: "Could not revoke" }).waitFor();
      check(await own.getByText("Hosts: b.example", { exact: true }).count() === 1, "Failed revoke keeps rule");
      failDelete = false;
      await revoke.click();
      await page.getByRole("status").filter({ hasText: "Revoking permission" }).waitFor();
      check(await revoke.isDisabled(), "Disable concurrent revoke");
      check(deletedIds.at(-1) === initial[1].id, "Revoke exact host rule id");
      releaseDelete();
      await revoke.waitFor({ state: "detached" });
      await page.reload();
      await own.getByText("Hosts: a.example", { exact: true }).waitFor();
      check(await own.getByText("Hosts: b.example", { exact: true }).count() === 0, "Reload reflects persisted revoke");
      await inherited.getByText("Hosts: global.example", { exact: true }).waitFor();
      failRead = true;
      await page.getByRole("button", { name: "Reload permissions", exact: true }).click();
      await page.getByRole("alert").filter({ hasText: "Showing the last loaded rules" }).waitFor();
      check(await own.getByRole("button").isDisabled(), "Stale rules cannot be revoked");
      failRead = false;
      rules = [];
      await page.getByRole("button", { name: "Reload permissions", exact: true }).click();
      await own.getByText("No always-allow rules for this bot.", { exact: true }).waitFor();
      check(!(await page.locator("body").innerText()).includes("SECRET"), "No raw error content");
      results.push({ width, theme, result: "passed" });
    }
  }
  check(deletedIds.every((id) => id === initial[1].id), "Only the selected owned rule was targeted");
  await page.unrouteAll({ behavior: "wait" });
  return { results, deletes: deletedIds.length, fixture: "two hosts plus an inherited global rule; API mocked, ownership also verified by PG" };
}
