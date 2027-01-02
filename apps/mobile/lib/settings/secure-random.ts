import { getRandomValues } from "expo-crypto";

// React Native has no crypto.getRandomValues. The gateway sign-in sealing (gateway-answer.ts) draws
// its AES key, IV and OAEP seed from it, so the app installs the platform's secure generator.
if (typeof globalThis.crypto?.getRandomValues !== "function") {
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { ...globalThis.crypto, getRandomValues: <T extends ArrayBufferView | null>(array: T) => {
      if (!(array instanceof Uint8Array)) throw new TypeError("Only Uint8Array random values are supported");
      return getRandomValues(array) as T;
    } },
  });
}
