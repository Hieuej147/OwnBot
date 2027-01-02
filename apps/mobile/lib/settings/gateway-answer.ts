import { gcm } from "@noble/ciphers/aes.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { GatewaySignInAnswerSchema, gatewaySignInAnswerContext, type GatewaySignInAnswer, type GatewaySignInFlow } from "@ownbot/contracts";
import { OAEP, mgf1, type PublicKey } from "micro-rsa-dsa-dh/rsa.js";

// React Native has no WebCrypto, so the phone seals a gateway answer the way the web does with
// crypto.subtle: a fresh AES-256-GCM key encrypts the secret, bound to the flow by the shared
// additional data, and RSA-OAEP (SHA-256, MGF1-SHA-256, no label) wraps that key for the gateway.
const oaep = OAEP(sha256, mgf1(sha256));
// DER of the rsaEncryption algorithm OID, 1.2.840.113549.1.1.1.
const RSA_ENCRYPTION = Uint8Array.of(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01);

/** Reads one DER element at `offset`: its tag, and where its content starts and ends. */
function element(der: Uint8Array, offset: number) {
  const tag = der[offset];
  let length = der[offset + 1];
  let start = offset + 2;
  if (tag === undefined || length === undefined) throw new Error("Truncated public key");
  if (length & 0x80) {
    const bytes = length & 0x7f;
    if (bytes < 1 || bytes > 2) throw new Error("Unsupported public key length");
    length = 0;
    for (let index = 0; index < bytes; index++) length = length * 256 + (der[start + index] ?? Number.NaN);
    start += bytes;
  }
  const end = start + length;
  if (!Number.isInteger(end) || end > der.length) throw new Error("Truncated public key");
  return { tag, start, end };
}

function expect(der: Uint8Array, offset: number, tag: number) {
  const found = element(der, offset);
  if (found.tag !== tag) throw new Error("Unexpected public key structure");
  return found;
}

const integer = (bytes: Uint8Array) => bytes.reduce((value, byte) => (value << 8n) | BigInt(byte), 0n);

/** The modulus and exponent of an RSA SubjectPublicKeyInfo, as the gateway exports it. */
export function rsaPublicKeyFromSpki(der: Uint8Array): PublicKey {
  const spki = expect(der, 0, 0x30);
  if (spki.end !== der.length) throw new Error("Unexpected public key structure");
  const algorithm = expect(der, spki.start, 0x30);
  const oid = expect(der, algorithm.start, 0x06);
  const id = der.subarray(oid.start, oid.end);
  if (id.length !== RSA_ENCRYPTION.length || id.some((byte, index) => byte !== RSA_ENCRYPTION[index])) throw new Error("Not an RSA public key");
  const bits = expect(der, algorithm.end, 0x03);
  if (der[bits.start] !== 0) throw new Error("Unexpected public key structure");
  const key = expect(der, bits.start + 1, 0x30);
  const modulus = expect(der, key.start, 0x02);
  const exponent = expect(der, modulus.end, 0x02);
  return { n: integer(der.subarray(modulus.start, modulus.end)), e: integer(der.subarray(exponent.start, exponent.end)) };
}

const decode = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
const encode = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));

/** Encrypts a pasted key or setup token for the gateway flow that asked for it. */
export function sealGatewayAnswer(flow: GatewaySignInFlow, secret: string): GatewaySignInAnswer {
  if (!flow.challenge || flow.challenge.kind === "device" || !flow.nonce) throw new Error("Credential challenge is missing");
  const publicKey = rsaPublicKeyFromSpki(decode(flow.challenge.publicKey));
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const plaintext = new TextEncoder().encode(secret);
  try {
    const ciphertext = gcm(key, iv, gatewaySignInAnswerContext(flow.id, flow.nonce)).encrypt(plaintext);
    return GatewaySignInAnswerSchema.parse({
      nonce: flow.nonce, iv: encode(iv), wrappedKey: encode(oaep.encrypt(publicKey, key)), ciphertext: encode(ciphertext),
    });
  } finally {
    plaintext.fill(0);
    key.fill(0);
  }
}
