const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

export function untrustedJson(entries: unknown): string {
  // Prevent data from introducing markup, a code fence, or a physical line break.
  return JSON.stringify(entries).replace(/[<&`\u0085\u2028\u2029]/gu, (character) => (
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
  ));
}
