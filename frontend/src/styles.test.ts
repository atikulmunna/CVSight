import { readFileSync } from "node:fs";
import path from "node:path";

import { expect, it } from "vitest";

it("keeps all text at 12 px or larger", () => {
  const styles = readFileSync(path.join(import.meta.dirname, "styles.css"), "utf8");
  const sizes = [...styles.matchAll(/font-size: ([\d.]+)px/g)].map((match) => Number(match[1]));

  expect(sizes.length).toBeGreaterThan(0);
  expect(sizes.filter((size) => size < 12)).toEqual([]);
});
