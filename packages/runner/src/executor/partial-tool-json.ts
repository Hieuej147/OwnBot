/*
 * Closed-value extraction adapted from AG-UI's a2ui-middleware/src/json-extract.ts.
 * MIT License
 * Copyright (c) 2025
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

type JsonObject = Record<string, unknown>;
type Container = {
  value: JsonObject | unknown[];
  key?: string;
  state: "first" | "key" | "colon" | "value" | "separator";
};

const MAX_DEPTH = 16;
const whitespace = /^[\x20\t\r\n]$/;

/** Reads each input character once. Open containers are visible only through explicit field lookups. */
export class PartialToolJson {
  private readonly stack: Container[] = [];
  private token: { chunks: string[]; string: boolean; escape: boolean } | undefined;
  private root: JsonObject | undefined;

  constructor(private readonly inspect: (value: string) => void) {}

  get complete(): JsonObject | undefined {
    return this.stack.length === 0 ? this.root : undefined;
  }

  field(path: readonly (string | number)[], allowOpen = false): unknown {
    let value: unknown = this.root;
    for (const [index, key] of path.entries()) {
      if (!value || typeof value !== "object") return undefined;
      if (Array.isArray(value) ? typeof key !== "number" : typeof key !== "string") return undefined;
      if (Object.hasOwn(value, key)) value = (value as JsonObject)[String(key)];
      else {
        if (!allowOpen && index === path.length - 1) return undefined;
        const parent = this.stack.findIndex((entry) =>
          entry.value === value && (Array.isArray(entry.value) ? entry.value.length : entry.key) === key);
        value = parent < 0 ? undefined : this.stack[parent + 1]?.value;
      }
    }
    return value;
  }

  /** Decodes a string prefix through the last complete escape, including in an open object. */
  string(path: readonly string[]): string | undefined {
    const value = this.field(path);
    if (value !== undefined) return typeof value === "string" ? value : undefined;
    const parent = this.stack.at(-1);
    if (!this.token?.string || parent?.state !== "value" || parent.key !== path.at(-1) ||
      parent.value !== this.field(path.slice(0, -1), true)) return;

    let raw = this.token.chunks.join("");
    const end = /u[\da-f]{0,3}$/i.exec(raw)?.index ?? raw.length;
    let start = end;
    while (raw[start - 1] === "\\") start--;
    if ((end - start) % 2 === 1) raw = raw.slice(0, end - 1);
    const decoded: string = JSON.parse(raw + '"');
    // A Unicode escape or a provider delta can end between the two UTF-16 code units.
    return decoded.replace(/[\uD800-\uDBFF]$/u, "");
  }

  /** Includes closed values along the open branch without exposing an unfinished token. */
  partial(path: readonly (string | number)[]): unknown {
    const value = this.field(path, true);
    const start = this.stack.findIndex((entry) => entry.value === value);
    if (start < 0) return value;
    let snapshot = this.stack.at(-1)!.value;
    for (let index = this.stack.length - 2; index >= start; index--) {
      const parent = this.stack[index]!;
      snapshot = Array.isArray(parent.value) ? [...parent.value, snapshot] : { ...parent.value, [parent.key!]: snapshot };
    }
    return snapshot;
  }

  append(delta: string): void {
    let tokenStart = 0;
    for (let cursor = 0; cursor < delta.length; cursor++) {
      const char = delta[cursor]!;
      if (this.token) {
        if (this.token.string) {
          if (this.token.escape) this.token.escape = false;
          else if (char === "\\") this.token.escape = true;
          else if (char === '"') this.closeToken(delta.slice(tokenStart, cursor + 1));
          else if (char < " ") this.invalid();
          continue;
        }
        if (!whitespace.test(char) && !",]}".includes(char)) {
          if (!/[0-9aeflnrstuE.+-]/.test(char)) this.invalid();
          continue;
        }
        this.closeToken(delta.slice(tokenStart, cursor));
      }
      if (whitespace.test(char)) continue;
      const parent = this.stack.at(-1);
      if (!parent) {
        if (this.root || char !== "{") this.invalid();
        this.root = {};
        this.stack.push({ value: this.root, state: "first" });
        continue;
      }
      const array = Array.isArray(parent.value);
      if (char === (array ? "]" : "}") && (parent.state === "first" || parent.state === "separator")) {
        this.stack.pop();
        if (this.stack.length) this.accept(parent.value);
      } else if (parent.state === "separator" && char === ",") {
        parent.state = array ? "value" : "key";
      } else if (parent.state === "colon" && char === ":") {
        parent.state = "value";
      } else if (!array && (parent.state === "first" || parent.state === "key")) {
        if (char !== '"') this.invalid();
        this.startToken(true);
        tokenStart = cursor;
      } else if (parent.state === "value" || (array && parent.state === "first")) {
        if (char === "{" || char === "[") {
          if (this.stack.length >= MAX_DEPTH) this.invalid();
          this.stack.push({ value: char === "{" ? {} : [], state: "first" });
        } else {
          if (!/["0-9tfn-]/.test(char)) this.invalid();
          this.startToken(char === '"');
          tokenStart = cursor;
        }
      } else this.invalid();
    }
    if (this.token && delta.length > tokenStart) this.token.chunks.push(delta.slice(tokenStart));
  }

  private startToken(string: boolean): void {
    this.token = { chunks: [], string, escape: false };
  }

  private closeToken(tail: string): void {
    const { chunks } = this.token!;
    chunks.push(tail);
    const value: unknown = JSON.parse(chunks.join(""));
    this.token = undefined;
    if (typeof value === "string") this.inspect(value);
    const parent = this.stack.at(-1)!;
    if (!Array.isArray(parent.value) && (parent.state === "key" || parent.state === "first")) {
      if (typeof value !== "string" || Object.hasOwn(parent.value, value) ||
        value === "__proto__" || value === "constructor" || value === "prototype") this.invalid();
      parent.key = value;
      parent.state = "colon";
    } else this.accept(value);
  }

  private accept(value: unknown): void {
    const parent = this.stack.at(-1)!;
    if (Array.isArray(parent.value)) parent.value.push(value);
    else parent.value[parent.key!] = value;
    parent.state = "separator";
    delete parent.key;
  }

  private invalid(): never {
    throw new SyntaxError("Invalid partial tool arguments");
  }
}
