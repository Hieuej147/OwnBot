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

## Grant bot access

Open a person’s access settings in **People** to manage which bots they can use. A bot grant is separate from host membership. Connection credentials, computer access, and shared provider access have their own authorization. A conversation held by one member stays scoped to that member.

## Remove access

Use **People** to change a role, revoke access, or restore a revoked person. Review the account’s active sessions and device keys before revoking an individual credential. **Sign-in activity** shows recent sign-ins and refusals. Use the audit view for governance actions.

Members can create and revoke their own keys under **Settings → Devices**. Give the key a name, then copy the one-time value into the OwnBot app. The list shows when each active key was created and last used. See [Client API contracts](../packages/contracts/README.md#device-authentication) for device authentication.
