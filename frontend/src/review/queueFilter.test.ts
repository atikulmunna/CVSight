import { describe, expect, it } from "vitest";

import type { ReviewItem } from "./api";
import { filterQueue, NO_FILTER } from "./queueFilter";

const COLA = { skuId: "cola", skuName: "Cola 500 ml" };
const WATER = { skuId: "water", skuName: "Aqua 1 l" };
const items = [
  item("1", COLA, "propagated_origin", "low_agreement"),
  item("2", WATER, "propagated_origin"),
  item("3", {}, "unknown_status"),
  item("4", { classType: "gap" }, "low_agreement"),
];

describe("review queue filter", () => {
  it("offers every reason and SKU with its number of items", () => {
    const queue = filterQueue(items, NO_FILTER);

    expect(queue.shown).toEqual(items);
    expect(queue.reasons.map(({ label, count }) => [label, count])).toEqual([
      ["propagated_origin label", 2],
      ["low_agreement label", 2],
      ["unknown_status label", 1],
    ]);
    expect(queue.skus.map(({ label, count }) => [label, count])).toEqual([
      ["Aqua 1 l", 1],
      ["Cola 500 ml", 1],
      ["Unassigned", 1],
      ["Visible gap", 1],
    ]);
  });

  it("combines a reason and a SKU, and offers only SKUs with that reason", () => {
    const queue = filterQueue(items, { reason: "propagated_origin", sku: "cola" });

    expect(queue.shown.map((entry) => entry.annotationId)).toEqual(["1"]);
    expect(queue.skus.map((option) => option.value)).toEqual(["water", "cola"]);
  });

  it("drops a choice that no item matches any more", () => {
    const queue = filterQueue(items.slice(1), { reason: "propagated_origin", sku: "cola" });

    expect(queue.filter).toEqual({ reason: "propagated_origin", sku: "" });
    expect(queue.shown.map((entry) => entry.annotationId)).toEqual(["2"]);
    expect(filterQueue(items.slice(2), { reason: "propagated_origin", sku: "" })).toMatchObject({
      filter: NO_FILTER,
      shown: items.slice(2),
    });
  });
});

function item(id: string, values: Partial<ReviewItem>, ...codes: string[]): ReviewItem {
  return {
    annotationId: id,
    annotationRevision: 1,
    imageId: "image",
    imageName: "shelf.jpg",
    imageUrl: "/api/images/image/media/canonical",
    classType: "product",
    skuId: null,
    skuName: null,
    riskScore: 50,
    riskReasons: codes.map((code) => ({
      code: code as ReviewItem["riskReasons"][number]["code"],
      label: `${code} label`,
      weight: 50,
      blocking: true,
    })),
    needsOwnDecision: false,
    resolved: false,
    ...values,
  };
}
