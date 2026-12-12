# Messaging

Connect Slack or Microsoft Teams to a bot. An inbound message needs a valid provider verification and an explicit sender binding. Automatic replies and routine notifications require separate opt-in.

## Enable a provider on the host

Set `MESSAGING_ENABLED=1`, set `OWNBOT_PUBLIC_URL`, and configure the exact service URLs for the provider you use. Both API and worker need the same settings and secrets key. See [Configuration](configuration.md#enable-slack-or-microsoft-teams).

| Provider | Host settings | Bot credentials |
| --- | --- | --- |
| Slack | Full `chat.postMessage` URL | Signing secret and bot token |
| Microsoft Teams | Bot Connector JWKS URL, OAuth token URL, and exact service base URLs | App ID and client secret |

## Bind a conversation and sender

1. Open **Messaging** in the bot’s settings and save the provider credentials.
2. Copy the generated endpoint into the provider app’s inbound messaging configuration. OwnBot’s endpoint has the form `/api/messaging/<provider>/<integration-id>`.
3. Add an allowed sender. Enter the Slack workspace, channel, and sender user IDs, or the Teams tenant, conversation, and sender Entra object IDs.
4. Check **Allow automatic replies and routine notifications** only if the integration should send messages back to that conversation.
5. Send a test message from the allowed sender and inspect the bot’s delivery history.

## Set up the provider app

| Provider | What to configure |
| --- | --- |
| Slack | Enable **Event Subscriptions** and use the generated endpoint as the request URL. Subscribe to `app_mention`, and to message events for the conversations the bot should read. The bot token needs `chat:write` to reply. |
| Microsoft Teams | Set the generated endpoint as the messaging endpoint of the Azure Bot. Use its App ID and client secret, and add the app to the team or chat. |

Save the Slack credentials in OwnBot before you enter the request URL. Slack sends a signed challenge to the endpoint, and OwnBot can only answer it once it has the signing secret.

## What crosses the connection

- OwnBot accepts text messages. It ignores messages from bots, message edits, and messages without text.
- A reply goes to the thread or conversation the message came from. OwnBot sends plain text and cuts a reply at 4,000 characters.
- If the provider limits the request rate, OwnBot tries again later. If the provider’s answer is unclear, the delivery is marked uncertain, so check the conversation before you resend.

## Fix a connection that does not work

| What you see | What to check |
| --- | --- |
| Slack does not accept the request URL | The public URL reaches the host, the signing secret is saved, and the host clock is correct. A signature is valid for five minutes. |
| A message gets no run | The workspace, conversation, and sender IDs match the allowed sender. |
| The bot runs but nothing is sent | Automatic replies are enabled for that sender, and the delivery history shows no failure. |
| A Teams message is refused | The conversation’s service URL is in `MESSAGING_TEAMS_SERVICE_URLS`, including its region path. |

## Withdraw access

The host verifies Slack signatures or Teams bearer tokens and checks the destination against configured endpoints. Revoke the sender binding or remove the provider integration to withdraw access. You can inspect or delete saved memories for a binding in the same panel.
