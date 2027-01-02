import { generateKeyPairSync, webcrypto } from "node:crypto";
import { gatewaySignInAnswerContext, type GatewaySignInFlow } from "@ownbot/contracts";
import { expect, test } from "vitest";
import { rsaPublicKeyFromSpki, sealGatewayAnswer } from "./gateway-answer";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const spki = publicKey.export({ type: "spki", format: "der" });
const flow: GatewaySignInFlow = {
  id: "11111111-1111-4111-8111-111111111111", expiresAt: Date.now() + 60_000, state: "connecting",
  nonce: "a1".repeat(32), challenge: { kind: "api_key", publicKey: spki.toString("base64") },
};

// The gateway's own steps (apps/model-gateway/src/gateway-sign-in.ts validateAnswer).
async function gatewayOpens(answer: ReturnType<typeof sealGatewayAnswer>, flowId = flow.id) {
  const rsa = await webcrypto.subtle.importKey("pkcs8", privateKey.export({ type: "pkcs8", format: "der" }),
    { name: "RSA-OAEP", hash: "SHA-256" }, false, ["unwrapKey"]);
  const key = await webcrypto.subtle.unwrapKey("raw", Buffer.from(answer.wrappedKey, "base64"), rsa,
    "RSA-OAEP", { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  return Buffer.from(await webcrypto.subtle.decrypt({
    name: "AES-GCM", iv: Buffer.from(answer.iv, "base64"), additionalData: gatewaySignInAnswerContext(flowId, answer.nonce),
  }, key, Buffer.from(answer.ciphertext, "base64"))).toString("utf8");
}

test("the gateway opens a key the phone sealed, as it opens one from the web", async () => {
  const secret = "sk-or-v1-sample-ключ-キー";
  const answer = sealGatewayAnswer(flow, secret);
  expect(answer.nonce).toBe(flow.nonce);
  expect(answer.ciphertext).not.toContain(secret);
  await expect(gatewayOpens(answer)).resolves.toBe(secret);
  // A fresh key and IV every time, so two answers never repeat.
  expect(sealGatewayAnswer(flow, secret).wrappedKey).not.toBe(answer.wrappedKey);
});

test("a sealed answer only opens for the flow it was made for", async () => {
  const answer = sealGatewayAnswer(flow, "sample-key");
  await expect(gatewayOpens(answer, "22222222-2222-4222-8222-222222222222")).rejects.toThrow();
});

test("the phone reads the gateway's exported public key", () => {
  const jwk = publicKey.export({ format: "jwk" });
  const big = (value: string) => BigInt("0x" + Buffer.from(value, "base64url").toString("hex"));
  expect(rsaPublicKeyFromSpki(spki)).toEqual({ n: big(jwk.n!), e: big(jwk.e!) });
});

test("a device challenge, a missing nonce or a key that is not RSA is refused", () => {
  expect(() => sealGatewayAnswer({ ...flow, challenge: { kind: "device", url: "https://auth.openai.com/codex/device", code: "ABCD-1234" } }, "x")).toThrow();
  expect(() => sealGatewayAnswer({ ...flow, nonce: undefined }, "x")).toThrow();
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" });
  expect(() => rsaPublicKeyFromSpki(ec)).toThrow("Not an RSA public key");
  expect(() => rsaPublicKeyFromSpki(spki.subarray(0, 40))).toThrow();
});
