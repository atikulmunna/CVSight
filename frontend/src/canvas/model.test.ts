import { describe, expect, it } from "vitest";

import type { AnnotationBox } from "./model";
import {
  boxPositions,
  confidenceOrder,
  nearestShelfRow,
  parseCanvasFixture,
  readingRows,
  spatialReadingOrder,
} from "./model";

function box(id: string, x: number, y: number): AnnotationBox {
  return {
    id,
    serverId: null,
    imageId: null,
    revision: null,
    x,
    y,
    width: 20,
    height: 40,
    polygon: null,
    classType: "product",
    state: "verified",
    lifecycleState: "verified",
    reviewState: "accepted",
    sku: id,
    skuId: null,
    confidence: 0.9,
    occluded: false,
    truncated: false,
    shelfRow: null,
    imageIndex: 0,
  };
}

function fixture(boxes: Array<Record<string, unknown>>) {
  return {
    image: { width: 200, height: 100 },
    images: [{ id: "image", url: "/image.jpg", x: 0, y: 0, width: 200, height: 100 }],
    boxes,
  };
}

describe("canvas model", () => {
  it("orders boxes by visual row and then left to right", () => {
    const ordered = spatialReadingOrder([
      box("bottom-right", 80, 50),
      box("top-right", 80, 3),
      box("bottom-left", 10, 48),
      box("top-left", 10, 5),
    ]);

    expect(ordered.map((item) => item.id)).toEqual([
      "top-left",
      "top-right",
      "bottom-left",
      "bottom-right",
    ]);
  });

  it("groups boxes into shelf rows, by recorded row or by height", () => {
    const top = [box("b", 60, 10), box("a", 10, 12)];
    const bottom = [box("c", 30, 80)];

    expect(readingRows([...bottom, ...top]).map((row) => row.map(({ id }) => id))).toEqual([
      ["a", "b"],
      ["c"],
    ]);
    const recorded = [
      { ...box("x", 10, 80), shelfRow: 0 },
      { ...box("y", 50, 10), shelfRow: 1 },
    ];
    expect(readingRows(recorded).map((row) => row.map(({ id }) => id))).toEqual([["x"], ["y"]]);
  });

  it("ignores a recorded row that every box shares, because it tells no shelves apart", () => {
    const boxes = [
      { ...box("low", 10, 80), shelfRow: 0 },
      { ...box("high", 50, 10), shelfRow: 0 },
      box("high-left", 10, 10),
    ];

    expect(readingRows(boxes).map((row) => row.map(({ id }) => id))).toEqual([
      ["high-left", "high"],
      ["low"],
    ]);
  });

  it("gives a new box the nearest recorded row, or none when no shelves are told apart", () => {
    const recorded = [
      { ...box("top", 10, 10), shelfRow: 0 },
      { ...box("lower", 10, 80), shelfRow: 1 },
    ];

    expect(nearestShelfRow(recorded, 95)).toBe(1);
    expect(nearestShelfRow([box("a", 10, 10), box("b", 10, 80)], 95)).toBeNull();
    // One recorded row says nothing about the other shelves on the photo.
    expect(nearestShelfRow([recorded[0]!, box("lower", 10, 80)], 95)).toBeNull();
  });

  describe("box positions", () => {
    const positions = (boxes: AnnotationBox[]) => Object.fromEntries(boxPositions(boxes));

    it("counts rows and places from 1 and skips deleted boxes", () => {
      expect(
        positions([
          box("c", 10, 80),
          box("b", 60, 10),
          { ...box("deleted", 30, 10), lifecycleState: "rejected" },
          box("a", 10, 12),
        ]),
      ).toEqual({ a: "Row 1, #1", b: "Row 1, #2", c: "Row 2, #1" });
    });

    it("keeps recorded row numbers and says when a row is missing", () => {
      expect(
        positions([
          { ...box("top", 10, 10), shelfRow: 0 },
          { ...box("lower", 10, 80), shelfRow: 4 },
          box("unset", 60, 80),
        ]),
      ).toEqual({ top: "Row 0, #1", lower: "Row 4, #1", unset: "No row, #1" });
    });

    it("does not count price labels as shelf rows", () => {
      expect(
        positions([
          box("top", 10, 0),
          { ...box("price", 10, 50), classType: "shelf_label" },
          { ...box("gap", 10, 100), classType: "gap" },
        ]),
      ).toEqual({ top: "Row 1, #1", price: "Row 1, #1", gap: "Row 2, #1" });
    });
  });

  it("puts the least confident waiting proposals first, then the rest in reading order", () => {
    const proposal = (id: string, x: number, confidence: number | null) => ({
      ...box(id, x, 10),
      state: "unverified" as const,
      lifecycleState: "proposed" as const,
      reviewState: "unreviewed" as const,
      confidence,
    });
    const flagged = { ...proposal("f", 5, 0.1), state: "flagged" as const, reviewState: "flagged" as const };

    const ordered = confidenceOrder([
      box("verified", 0, 10),
      proposal("sure", 20, 0.95),
      proposal("doubtful", 40, 0.3),
      proposal("drawn", 60, null),
      flagged,
    ]);

    expect(ordered.map(({ id }) => id)).toEqual(["doubtful", "sure", "drawn", "verified", "f"]);
  });

  it("validates and maps the local real-fixture contract", () => {
    const parsed = parseCanvasFixture(
      fixture([
        {
          id: "box-1",
          x: 10,
          y: 10,
          width: 20,
          height: 30,
          kind: "product",
          state: "unverified",
          sku: "Test SKU",
          confidence: 0.8,
          image_index: 0,
        },
      ]),
    );

    expect(parsed.annotations[0]).toMatchObject({
      id: "box-1",
      classType: "product",
      state: "unverified",
      polygon: null,
    });
  });

  it("reads the project type and treats fixtures without one as detection", () => {
    expect(parseCanvasFixture(fixture([])).projectType).toBe("object_detection");
    expect(
      parseCanvasFixture({ ...fixture([]), project_type: "instance_segmentation" }).projectType,
    ).toBe("instance_segmentation");
    expect(() => parseCanvasFixture({ ...fixture([]), project_type: "keypoints" })).toThrow(
      "project type",
    );
  });

  it("keeps a product outline from the fixture", () => {
    const outline = [[10, 10], [30, 25], [20, 40]];
    const parsed = parseCanvasFixture(
      fixture([
        {
          id: "box-1",
          x: 10,
          y: 10,
          width: 20,
          height: 30,
          polygon: outline,
          kind: "product",
          state: "unverified",
          image_index: 0,
        },
      ]),
    );

    expect(parsed.annotations[0]!.polygon).toEqual(outline);
  });

  it.each([
    [
      fixture([
        {
          id: "bad-box",
          x: 190,
          y: 10,
          width: 20,
          height: 30,
          kind: "product",
          state: "verified",
          image_index: 0,
        },
      ]),
      "exceeds fixture bounds",
    ],
    [
      {
        ...fixture([]),
        images: [
          {
            id: "image",
            url: "https://example.com/image.jpg",
            x: 0,
            y: 0,
            width: 200,
            height: 100,
          },
        ],
        boxes: [
          {
            id: "box",
            x: 1,
            y: 1,
            width: 10,
            height: 10,
            kind: "product",
            state: "verified",
            image_index: 0,
          },
        ],
      },
      "same-origin absolute path",
    ],
    ...[[[1, 1], [5, 5]], [[1, 1], [5, "5"], [1, 5]], [[1, 1, 1], [5, 5], [1, 5]]].map(
      (polygon) => [
        fixture([
          {
            id: "box",
            x: 1,
            y: 1,
            width: 4,
            height: 4,
            polygon,
            kind: "product",
            state: "verified",
            image_index: 0,
          },
        ]),
        "finite x, y points",
      ],
    ),
  ])("rejects invalid external fixture data", (value, message) => {
    expect(() => parseCanvasFixture(value)).toThrow(message);
  });
});
