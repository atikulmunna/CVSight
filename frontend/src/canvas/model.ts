import type { ProjectType } from "../projects/api";

export type AnnotationClass = "product" | "gap" | "shelf_label";
export type OverlayState = "unverified" | "verified" | "propagated" | "flagged";
export type AnnotationLifecycle = "proposed" | "verified" | "rejected";
export type AnnotationReviewState = "unreviewed" | "accepted" | "flagged";
// How the box list orders boxes, and so the order J and K step through.
export type ReviewOrder = "shelf" | "confidence";
export type PolygonPoint = [number, number];

export type AnnotationBox = {
  id: string;
  serverId: string | null;
  imageId: string | null;
  revision: number | null;
  x: number;
  y: number;
  width: number;
  height: number;
  // A product's outline in instance segmentation projects; the box is its bounds.
  polygon: PolygonPoint[] | null;
  classType: AnnotationClass;
  state: OverlayState;
  lifecycleState: AnnotationLifecycle;
  reviewState: AnnotationReviewState;
  sku: string;
  skuId: string | null;
  confidence: number | null;
  occluded: boolean;
  truncated: boolean;
  shelfRow: number | null;
  imageIndex: number;
};

export type FixtureImage = {
  id: string;
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type CanvasFixture = {
  name: string;
  // Instance segmentation projects outline products; detection projects box them.
  projectType: ProjectType;
  width: number;
  height: number;
  images: FixtureImage[];
  annotations: AnnotationBox[];
};

const MAX_FIXTURE_BOXES = 1_000;
export const MAX_POLYGON_POINTS = 1_000;
const OVERLAY_STATES = new Set<OverlayState>([
  "unverified",
  "verified",
  "propagated",
  "flagged",
]);
const ANNOTATION_CLASSES = new Set<AnnotationClass>([
  "product",
  "gap",
  "shelf_label",
]);

export function isAnnotationClass(value: unknown): value is AnnotationClass {
  return ANNOTATION_CLASSES.has(value as AnnotationClass);
}

export function spatialReadingOrder(annotations: AnnotationBox[]): AnnotationBox[] {
  return readingRows(annotations).flat();
}

// The boxes grouped into shelf rows, top to bottom, each row left to right. Recorded
// shelf rows win; without them, boxes whose centres sit at about the same height share a
// row.
export function readingRows(annotations: AnnotationBox[]): AnnotationBox[][] {
  if (hasRecordedRows(annotations)) {
    const byRow = new Map<number, AnnotationBox[]>();
    for (const box of annotations) {
      const key = box.shelfRow ?? Number.MAX_SAFE_INTEGER;
      const row = byRow.get(key);
      if (row) {
        row.push(box);
      } else {
        byRow.set(key, [box]);
      }
    }
    return [...byRow.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, row]) => row.sort(horizontalOrder));
  }

  const rows: Array<{
    center: number;
    averageHeight: number;
    boxes: AnnotationBox[];
  }> = [];
  const verticalOrder = [...annotations].sort(
    (left, right) => verticalCenter(left) - verticalCenter(right),
  );
  for (const box of verticalOrder) {
    const center = verticalCenter(box);
    const row = rows.find(
      (candidate) =>
        Math.abs(candidate.center - center) <=
        Math.max(16, Math.min(candidate.averageHeight, box.height) * 0.55),
    );
    if (!row) {
      rows.push({ center, averageHeight: box.height, boxes: [box] });
      continue;
    }
    const previousCount = row.boxes.length;
    row.boxes.push(box);
    row.center = (row.center * previousCount + center) / row.boxes.length;
    row.averageHeight =
      (row.averageHeight * previousCount + box.height) / row.boxes.length;
  }

  return rows
    .sort((left, right) => left.center - right.center)
    .map((row) => row.boxes.sort(horizontalOrder));
}

// One row shared by every box tells no shelves apart. Boxes drawn on a photo without rows
// used to be saved that way, as row 0 whatever their shelf.
function hasRecordedRows(annotations: AnnotationBox[]): boolean {
  const rows = annotations.map((box) => box.shelfRow).filter((row) => row !== null);
  return new Set(rows).size > 1;
}

// What people call each box on the photo: its shelf row and its place in that row, counted
// from 1. A recorded row keeps the number the Shelf row field shows. Price labels hang
// between the shelves, so they are counted apart from the facings.
export function boxPositions(annotations: AnnotationBox[]): Map<string, string> {
  const active = annotations.filter((box) => box.lifecycleState !== "rejected");
  const facings = active.filter((box) => box.classType !== "shelf_label");
  const labels = active.filter((box) => box.classType === "shelf_label");
  return new Map([...positionsInRows(facings), ...positionsInRows(labels)]);
}

function positionsInRows(boxes: AnnotationBox[]): Array<[string, string]> {
  const recorded = hasRecordedRows(boxes);
  return readingRows(boxes).flatMap((row, rowIndex) =>
    row.map((box, index): [string, string] => {
      const number = recorded ? box.shelfRow : rowIndex + 1;
      return [box.id, `${number === null ? "No row" : `Row ${number}`}, #${index + 1}`];
    }),
  );
}

// Proposals still to decide come first, least confident first, so a reviewer meets the
// doubtful ones before the sure ones. A proposal without a score, such as one drawn by
// hand, counts as sure. Everything else follows in reading order.
export function confidenceOrder(annotations: AnnotationBox[]): AnnotationBox[] {
  const reading = spatialReadingOrder(annotations);
  const waiting = reading
    .filter(isWaitingProposal)
    .sort((left, right) => (left.confidence ?? 1) - (right.confidence ?? 1));
  return [...waiting, ...reading.filter((box) => !isWaitingProposal(box))];
}

export function isWaitingProposal(box: AnnotationBox): boolean {
  return box.lifecycleState === "proposed" && box.reviewState !== "flagged";
}

export function overlayCue(box: AnnotationBox): string {
  if (box.classType === "gap") {
    return "hatch";
  }
  if (box.classType === "shelf_label") {
    return "dot";
  }
  const cues: Record<OverlayState, string> = {
    unverified: "dash",
    verified: "opacity",
    propagated: "double",
    flagged: "weight",
  };
  return cues[box.state];
}

export function parseCanvasFixture(value: unknown): CanvasFixture {
  const fixture = requireRecord(value, "fixture");
  const image = requireRecord(fixture.image, "fixture image");
  const width = requirePositiveNumber(image.width, "fixture width");
  const height = requirePositiveNumber(image.height, "fixture height");
  const sourceImages = requireArray(fixture.images, "fixture images");
  const sourceBoxes = requireArray(fixture.boxes, "fixture boxes");
  if (sourceImages.length === 0) {
    throw new Error("fixture must contain at least one image");
  }
  if (sourceBoxes.length > MAX_FIXTURE_BOXES) {
    throw new Error(`fixture must contain at most ${MAX_FIXTURE_BOXES} boxes`);
  }

  const images = sourceImages.map((source, index) =>
    parseFixtureImage(source, index, width, height),
  );
  const identifiers = new Set<string>();
  const annotations = sourceBoxes.map((source, index) => {
    const box = parseAnnotation(source, index, width, height, images.length);
    if (identifiers.has(box.id)) {
      throw new Error(`fixture contains duplicate box id ${box.id}`);
    }
    identifiers.add(box.id);
    return box;
  });

  return {
    name: typeof fixture.name === "string" ? fixture.name : "Local dense fixture",
    projectType: parseProjectType(fixture.project_type),
    width,
    height,
    images,
    annotations,
  };
}

// Local fixtures predate project types and are detection projects.
function parseProjectType(value: unknown): ProjectType {
  if (value === undefined) {
    return "object_detection";
  }
  if (value !== "object_detection" && value !== "instance_segmentation") {
    throw new Error("fixture project type is invalid");
  }
  return value;
}

function parseFixtureImage(
  value: unknown,
  index: number,
  fixtureWidth: number,
  fixtureHeight: number,
): FixtureImage {
  const image = requireRecord(value, `image ${index + 1}`);
  const parsed = {
    id: requireString(image.id, `image ${index + 1} id`),
    url: requireSafeImageUrl(image.url, `image ${index + 1} URL`),
    x: requireNonNegativeNumber(image.x, `image ${index + 1} x`),
    y: requireNonNegativeNumber(image.y, `image ${index + 1} y`),
    width: requirePositiveNumber(image.width, `image ${index + 1} width`),
    height: requirePositiveNumber(image.height, `image ${index + 1} height`),
  };
  if (parsed.x + parsed.width > fixtureWidth || parsed.y + parsed.height > fixtureHeight) {
    throw new Error(`image ${index + 1} exceeds fixture bounds`);
  }
  return parsed;
}

function parseAnnotation(
  value: unknown,
  index: number,
  fixtureWidth: number,
  fixtureHeight: number,
  imageCount: number,
): AnnotationBox {
  const source = requireRecord(value, `box ${index + 1}`);
  const classType = source.kind;
  const state = source.state;
  if (!isAnnotationClass(classType)) {
    throw new Error(`box ${index + 1} has an invalid class`);
  }
  if (typeof state !== "string" || !OVERLAY_STATES.has(state as OverlayState)) {
    throw new Error(`box ${index + 1} has an invalid state`);
  }
  const x = requireNonNegativeNumber(source.x, `box ${index + 1} x`);
  const y = requireNonNegativeNumber(source.y, `box ${index + 1} y`);
  const width = requirePositiveNumber(source.width, `box ${index + 1} width`);
  const height = requirePositiveNumber(source.height, `box ${index + 1} height`);
  if (x + width > fixtureWidth || y + height > fixtureHeight) {
    throw new Error(`box ${index + 1} exceeds fixture bounds`);
  }
  const imageIndex = source.image_index;
  if (
    typeof imageIndex !== "number" ||
    !Number.isInteger(imageIndex) ||
    imageIndex < 0 ||
    imageIndex >= imageCount
  ) {
    throw new Error(`box ${index + 1} has an invalid image index`);
  }

  return {
    id: requireString(source.id, `box ${index + 1} id`),
    serverId: optionalString(source.server_id),
    imageId: optionalString(source.image_id),
    revision: optionalPositiveInteger(source.revision, `box ${index + 1} revision`),
    x,
    y,
    width,
    height,
    polygon: optionalPolygon(source.polygon, `box ${index + 1} polygon`),
    classType,
    state: state as OverlayState,
    lifecycleState: parseLifecycle(source.lifecycle_state, state as OverlayState),
    reviewState: parseReviewState(source.review_state, state as OverlayState),
    sku: typeof source.sku === "string" ? source.sku : "Unknown SKU",
    skuId: optionalString(source.sku_id),
    confidence: optionalProbability(source.confidence, `box ${index + 1} confidence`),
    occluded: source.occluded === true,
    truncated: source.truncated === true,
    shelfRow:
      typeof source.shelf_row === "number" && Number.isInteger(source.shelf_row)
        ? source.shelf_row
        : null,
    imageIndex,
  };
}

function parseLifecycle(
  value: unknown,
  state: OverlayState,
): AnnotationLifecycle {
  if (value === "proposed" || value === "verified" || value === "rejected") {
    return value;
  }
  return state === "verified" ? "verified" : "proposed";
}

function parseReviewState(
  value: unknown,
  state: OverlayState,
): AnnotationReviewState {
  if (value === "unreviewed" || value === "accepted" || value === "flagged") {
    return value;
  }
  if (state === "verified") {
    return "accepted";
  }
  return state === "flagged" ? "flagged" : "unreviewed";
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  return value;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function optionalPositiveInteger(value: unknown, label: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

export function isPolygon(value: unknown): value is PolygonPoint[] {
  return (
    Array.isArray(value) &&
    value.length >= 3 &&
    value.length <= MAX_POLYGON_POINTS &&
    value.every(
      (point) =>
        Array.isArray(point) &&
        point.length === 2 &&
        point.every((coordinate) => typeof coordinate === "number" && Number.isFinite(coordinate)),
    )
  );
}

function optionalPolygon(value: unknown, label: string): PolygonPoint[] | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isPolygon(value)) {
    throw new Error(`${label} must have 3 to ${MAX_POLYGON_POINTS} finite x, y points`);
  }
  return value;
}

function requirePositiveNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive finite number`);
  }
  return value;
}

function requireNonNegativeNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative finite number`);
  }
  return value;
}

function optionalProbability(value: unknown, label: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`${label} must be between zero and one`);
  }
  return value;
}

function requireSafeImageUrl(value: unknown, label: string): string {
  const url = requireString(value, label);
  if (!url.startsWith("/") || url.startsWith("//") || url.includes("..")) {
    throw new Error(`${label} must be a same-origin absolute path`);
  }
  return url;
}

function verticalCenter(box: AnnotationBox): number {
  return box.y + box.height / 2;
}

function horizontalOrder(left: AnnotationBox, right: AnnotationBox): number {
  return left.x - right.x || left.id.localeCompare(right.id);
}

export function skuLabel(box: Pick<AnnotationBox, "classType" | "skuId" | "sku">): string {
  if (box.classType === "gap") {
    return "Visible gap";
  }
  if (box.classType === "shelf_label") {
    return "Shelf label";
  }
  return box.skuId === null ? "Unassigned" : box.sku;
}

// The shelf row of the box whose center is nearest to a height in the scene, so a new
// box lands in the row it was drawn on. Without recorded rows it stays automatic.
export function nearestShelfRow(annotations: AnnotationBox[], y: number): number | null {
  if (!hasRecordedRows(annotations)) {
    return null;
  }
  const rowCandidates = annotations.filter((box) => box.shelfRow !== null);
  return rowCandidates.reduce((closest, box) =>
    Math.abs(box.y + box.height / 2 - y) < Math.abs(closest.y + closest.height / 2 - y)
      ? box
      : closest,
  ).shelfRow;
}
