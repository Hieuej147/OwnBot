import { expect, test } from "vitest";
import { selectableText } from "./selectable-text";

test("Select text shows a bot answer as the words a person reads", () => {
  expect(selectableText("## Thu hoạch\n\nCắt **ngọn** cây, xem [hướng dẫn](https://example.com/basil).\n\n- Sáng sớm\n- `kéo sạch`"))
    .toBe("Thu hoạch\n\nCắt ngọn cây, xem hướng dẫn.\n\nSáng sớm\nkéo sạch");
});
