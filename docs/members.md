# Members

OwnBot has one bootstrap owner. Set up provider sign-in before inviting other people. The same host can run bots for different people while the API scopes their conversations and permissions.

## Choose a role

| Role | Access |
| --- | --- |
| Owner | Bootstraps the deployment. Can invite administrators and members, configure member provider access, and use administration pages. |
| Admin | Can invite members and administer non-owner accounts and deployment governance. |
| Member | Can work with their own and explicitly shared resources, subject to bot grants and team settings. |

The owner signs in with the verified address listed first in `INITIAL_ADMIN_EMAILS`. Role management is available for other accounts. The owner role is protected.

## Invite someone

1. Open **Admin → People** and create an invitation using the person’s email address.
2. Pick **Member**, or **Admin** if you are the owner and the person needs that role.
3. Copy the invitation link and deliver it privately. The invitation expires after 24 hours. It is tied to the invited address.
4. Ask the recipient to open the link and sign in with a provider account that verifies the same address. Domain restrictions still apply.
5. Check **People** after they join. Revoke any unused invitation when it is no longer needed.

If sign-in says an invitation is required, check the email returned by the provider, the link’s validity, and the deployment’s [sign-in settings](self-hosting.md#configure-sign-in).

## Use your workspace

Invited members and administrators each get a workspace for their bots, chats, files, groups, computers, routines, vault, and skills. Open **Settings** for personal options. Owners and administrators can also open **Host administration** to manage the deployment.

You can configure a private bot with any listed CLI provider. **Settings → Providers** shows your workspace’s access. A new private bot needs provider access before it can run. When the owner enables a Team key through the model gateway, members can use it for private bots and eligible host bots they have been granted access to.

The owner can also grant access to their provider account under **People → Access and sessions**. The grant sets the model or uses the provider default. If a bot or routine runs through that grant, its settings show the owner's model. Changes to the grant apply to the member's next run.

### Set provider quotas

In **People**, open a member's provider grant or Team key settings to set daily runs, concurrent runs, daily tokens, and daily cost in USD. Limits apply per member and per provider, with separate totals for owner grants and Team keys. Leave a field blank for unlimited use. Personal sign-ins use the member's own account and are outside these quotas.

Daily quotas reset at midnight UTC. The token quota combines reported input and output tokens. The cost field appears for providers whose adapters can report USD cost. It counts only known costs, so free models that report zero add nothing. Claude Code reports an API-price estimate for subscription usage. Pi uses the cost reported by its runtime, and ACP cost depends on the agent's reports.

**Settings → Providers** shows members their usage against the limits. A new run is refused when the recorded total has reached a limit. Runs already in progress can finish, so recorded usage can exceed the daily quota.

## Grant bot access

Open a person’s access settings in **People** to manage which bots they can use. A bot grant is separate from host membership. Connection credentials, computer access, and shared provider access have their own authorization. A conversation held by one member stays scoped to that member.

## Remove access

Use **People** to change a role, revoke access, or restore a revoked person. Review the account’s active sessions and device keys before revoking an individual credential. **Sign-in activity** shows recent sign-ins and refusals. Use the audit view for governance actions.

To sign in on a phone, enter your host address in the OwnBot app and tap **Sign in**. Sign in to the host in your browser if prompted, then check the device name and tap **Allow**. The app keeps the host address for next time.

Browser sign-in creates a device key that lasts 90 days. **Settings → Devices** shows when each active key was created and last used and lets you revoke it. You can also create a key there, copy its one-time value, and choose **Use a device key** in the app. See [Client API contracts](../packages/contracts/README.md#device-authentication) for device authentication.
