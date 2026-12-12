import { expectTypeOf, test } from "vitest";

test("the compiler provides no browser window or document globals", () => {
  expectTypeOf<Extract<"window" | "document", keyof typeof globalThis>>().toEqualTypeOf<never>();
});
