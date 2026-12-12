/** A remote agent's key lives in the owner's secret store; the bot form also tests the connection. */
export { createSecret, deleteSecret, rotateSecret } from "../../api/secrets";
export { testRemoteAgent } from "../../api/bots";
