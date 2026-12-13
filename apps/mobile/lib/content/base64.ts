const alphabet = new TextEncoder().encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");

export function base64(bytes: Uint8Array) {
  const encoded = new Uint8Array(Math.ceil(bytes.length / 3) * 4);
  for (let i = 0, j = 0; i < bytes.length; i += 3, j += 4) {
    const first = bytes[i]!;
    const second = bytes[i + 1] ?? 0;
    const third = bytes[i + 2] ?? 0;
    encoded[j] = alphabet[first >> 2]!;
    encoded[j + 1] = alphabet[((first & 3) << 4) | (second >> 4)]!;
    encoded[j + 2] = i + 1 < bytes.length ? alphabet[((second & 15) << 2) | (third >> 6)]! : 61;
    encoded[j + 3] = i + 2 < bytes.length ? alphabet[third & 63]! : 61;
  }
  return new TextDecoder().decode(encoded);
}
