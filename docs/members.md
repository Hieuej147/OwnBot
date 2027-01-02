# Members

OwnBot has one host owner. The owner can invite administrators and members to the same host. Each invited person gets a private workspace. The API scopes their conversations, files and permissions to them. Set up provider sign-in before you invite anyone.

You can manage people in the web app under **Host administration → People**, and in the mobile app under **Settings → People**. Both apps offer the same controls.

## Choose a role

| Role | What they can do |
| --- | --- |
| Owner | Bootstraps the host. Invites administrators and members, shares provider access and Team keys, sets Web access permission, and manages everyone except themselves. The owner role is protected. |
| Administrator | Invites members. Changes roles, grants bots and MCP servers, revokes sessions, and removes or restores anyone except the owner. Sees sign-in activity and host governance pages. Cannot share provider access or set Web access. |
| Member | Works in a private workspace with their own bots, chats, files, groups, computers, routines, vault and skills. Uses host bots that someone granted to them. |

The owner signs in with the verified address listed first in `INITIAL_ADMIN_EMAILS`. See [sign-in settings](self-hosting.md#configure-sign-in).

## Invite someone

1. Open **People** and choose **Invite someone** on mobile, or fill in the **Invitations** form on the web.
2. Enter the person's email address. Pick **Member**. The owner can also pick **Admin**.
3. Send the link privately. It works once, for 24 hours, and only for the invited address.
4. Ask the recipient to open the link and sign in with a provider account that verifies the same address. Domain restrictions still apply.
5. Check **People** after they join. Cancel any invitation that is no longer needed. Its link stops working.

If sign-in says an invitation is required, check the address the identity provider returned, the link's expiry, and the host's [sign-in settings](self-hosting.md#configure-sign-in).

## What members can do

A member's workspace works like the owner's for their own data. A member can create private bots, chat, start groups, run routines, use a bot computer, and keep keys in their vault. A member cannot see another person's chats or files.

Members can also use host bots granted to them. A chat that a member holds with a host bot stays scoped to that member. Members can edit, regenerate and branch their own messages.

Owners and administrators also see **Host administration**. Members do not.

## Give members provider access

A private bot needs provider access before it can run. A member has three ways to get it. The first that applies wins:

| Option | Who sets it up | Where |
| --- | --- | --- |
| Own sign-in | The member | **Settings → Providers → Connect account**, on web or mobile. The host must have that provider installed. |
| Owner's account | The owner, for one member | **People → Use my provider account**. Claude, Codex, Kimi and Mistral Vibe can use the owner's sign-in or API key. Copilot and Antigravity use the owner's API key. |
| Team key | The owner, for all members | **People → Team keys for members**. Members use the Team API key saved in **Host providers** through the model gateway. |

A member's own sign-in takes precedence for their private bots. An owner-account grant takes precedence over a Team key. Before sharing, the owner must acknowledge the provider terms. Sharing a personal subscription may break that provider's terms. The owner accepts that risk.

Owner-account grants can set a model or keep the provider default. Owner-account grants and Team keys can each set daily run, concurrent run, daily token and daily cost limits for each member. Limits are off by default; see [Set provider quotas](#set-provider-quotas). Members see their use and the reset time under **Settings → Providers**. Revoking an owner-account grant stops the runs that use it.

See [Share provider access with invited members](providers.md#share-provider-access-with-invited-members) for the provider list, key formats and native tool rules.

### Set provider quotas

In **People**, open a member's provider grant or Team key settings to set daily runs, concurrent runs, daily tokens, and daily cost in USD. Limits apply per member and per provider, with separate totals for owner grants and Team keys. Leave a field blank for unlimited use. Personal sign-ins use the member's own account and are outside these quotas.

Daily quotas reset at midnight UTC. The token quota combines reported input and output tokens. The cost field appears for providers whose adapters can report USD cost. It counts only known costs, so free models that report zero add nothing. Claude Code reports an API-price estimate for subscription usage. Pi uses the cost reported by its runtime, and ACP cost depends on the agent's reports.

**Settings → Providers** shows members their usage against the limits. A new run is refused when the recorded total has reached a limit. Runs already in progress can finish, so recorded usage can exceed the daily quota.

## Grant bots and MCP servers

Select a person in **People** and open **Access and sessions**.

- For each host bot, pick **None**, **Chat**, or **Manage**. **Manage** also lets the member edit the bot and its settings.
- A bot that runs a provider CLI uses the host's Team key when the member uses it. Only the owner can grant it, after acknowledging the provider terms. A provider without Team key support shows **Sharing unavailable**. You can still lower its level to **None**.
- Turn each MCP server on or off for the person.

A bot grant is separate from host membership. Connections, computers and provider access have their own permissions.

## Set Web access

A member's bot computer stays off the public internet until the member turns on **Web access** for that bot. The member needs the owner's permission first.

- **Members may turn on Web access** sets the permission for every member. Applying it replaces individual choices.
- After selecting a member in **People**, the owner can allow or revoke Web access for that member alone.
- **Visited hosts** lists the public hosts that member's computers reached recently.

See [Set Web access](computers.md#set-web-access) for the network rules.

## Review sessions and sign-ins

**Access and sessions** lists a person's browser sessions and device keys. Revoke one to sign that browser or phone out now. People can see and revoke their own device keys under **Settings → Devices** on the web.

**Sign-in activity** shows recent sign-ins, refusals, invitations, role changes and access changes, newest first. Use **Host audit** on the web for other governance actions.

## Remove access

Select a person in **People** and choose **Remove access**. Removal ends their sessions, revokes device keys and grants, and stops their routines. The host keeps their bots and chats. Their address is refused at sign-in.

If OwnBot cannot finish stopping the person's work, the person stays removed. Choose **Finish removing access** on mobile or **Retry cleanup** on the web. **Restore access** lets a removed person sign in again.

A member or admin can leave the host from **Settings → General → Leave host** on the web, or **Settings → Leave host** on mobile.

## Sign in on a phone

Enter your host address in the OwnBot app and tap **Sign in**. Sign in to the host in your browser if prompted, then check the device name and tap **Allow**. The app keeps the host address for next time.

Browser sign-in creates a device key that lasts 90 days. **Settings → Devices** on the web shows when each active key was created and last used, and lets you revoke it. You can also create a key there, copy its one-time value, and choose **Use a device key** in the app. See [Client API contracts](../packages/contracts/README.md#device-authentication) for device authentication.
