import { expect, it } from "vitest";

import { counted } from "./counted";

it("matches the noun to the number", () => {
  expect(counted(0, "image")).toBe("0 images");
  expect(counted(1, "image")).toBe("1 image");
  expect(counted(2, "box", "boxes")).toBe("2 boxes");
});
