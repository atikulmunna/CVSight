export type ProjectVersionStatus = "working" | "released" | "frozen";
export const TRAINING_FORMATS = ["coco", "yolo", "yolo-seg", "csv", "createml", "tfrecord"] as const;
export type TrainingFormat = (typeof TRAINING_FORMATS)[number];
export type ProjectExportType = "detection" | "recognition" | TrainingFormat;
export type ClassMode = "product" | "sku";
export type SplitPercentages = { train: number; valid: number; test: number };
const EXPORT_TYPES: readonly ProjectExportType[] = ["detection", "recognition", ...TRAINING_FORMATS];

export type VersionReviewSignoff = {
  signedBy: string;
  signedAt: string;
  reviewedAnnotationCount: number;
  riskItemCount: number;
  leftOutImageCount: number;
};

export type ProjectVersion = {
  id: string;
  datasetId: string;
  parentVersionId: string | null;
  createdAt: string;
  snapshotAt: string | null;
  status: ProjectVersionStatus;
  imageCount: number;
  reviewSignoff: VersionReviewSignoff | null;
  exportTypes: ProjectExportType[];
};

// The photos a release holds: all of the version's, except those left out at sign-off.
export function releasedImageCount(version: ProjectVersion): number {
  return version.imageCount - (version.reviewSignoff?.leftOutImageCount ?? 0);
}

export type WorkingVersionReview = {
  totalRiskItems: number;
  unresolvedCount: number;
  resolvedCount: number;
  unfinishedImageCount: number;
};

export type ReadinessSku = { id: string; name: string; boxes: number; previousBoxes: number };
export type ReadinessSplit = { name: keyof SplitPercentages; images: number; boxes: number };

// What a release of the version would hold if it were signed off now.
export type ReleaseReadiness = {
  images: { total: number; finished: number };
  boxes: number;
  productsWithoutSku: number;
  minSkuBoxes: number;
  skuCount: number;
  scarceSkuCount: number;
  // Fewest boxes first. The API lists a limited number.
  skus: ReadinessSku[];
  splits: ReadinessSplit[];
  previous: { boxes: number; addedImages: number; removedImages: number } | null;
};

export class ProjectVersionsApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super("project versions request failed");
  }
}

export async function loadProjectVersions(
  projectId: string,
  fetcher: typeof fetch = fetch,
): Promise<ProjectVersion[]> {
  const validatedProjectId = uuid(projectId);
  const response = await fetcher(`/api/datasets/${encodeURIComponent(validatedProjectId)}/versions`, {
    headers: { Accept: "application/json" },
  });
  const body = await responseBody(response);
  if (!response.ok) {
    throw requestError(response.status, body);
  }
  if (!Array.isArray(body)) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  const versions = body.map(parseVersion);
  const versionIds = new Set(versions.map((version) => version.id));
  if (
    versions.some((version) => version.datasetId !== validatedProjectId) ||
    versionIds.size !== versions.length ||
    versions.filter((version) => version.status === "working").length > 1
  ) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return versions;
}

export async function loadWorkingVersionReview(
  versionId: string,
  fetcher: typeof fetch = fetch,
): Promise<WorkingVersionReview> {
  const response = await fetcher(
    `/api/dataset-versions/${encodeURIComponent(uuid(versionId))}/review-queue`,
    { headers: { Accept: "application/json" } },
  );
  const body = await responseBody(response);
  if (!response.ok) {
    throw requestError(response.status, body);
  }
  const queue = record(body);
  const review = {
    totalRiskItems: nonNegativeInteger(queue.total_risk_items),
    unresolvedCount: nonNegativeInteger(queue.unresolved_count),
    resolvedCount: nonNegativeInteger(queue.resolved_count),
    unfinishedImageCount: nonNegativeInteger(queue.unfinished_image_count),
  };
  if (review.unresolvedCount + review.resolvedCount !== review.totalRiskItems) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return review;
}

export async function loadReleaseReadiness(
  versionId: string,
  fetcher: typeof fetch = fetch,
): Promise<ReleaseReadiness> {
  const response = await fetcher(
    `/api/dataset-versions/${encodeURIComponent(uuid(versionId))}/readiness`,
    { headers: { Accept: "application/json" } },
  );
  const body = await responseBody(response);
  if (!response.ok) {
    throw requestError(response.status, body);
  }
  const data = record(body);
  const readiness = parseReadiness(data);
  if (
    data.dataset_version_id !== versionId ||
    readiness.images.finished > readiness.images.total ||
    readiness.scarceSkuCount > readiness.skuCount ||
    readiness.skus.length > readiness.skuCount
  ) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return readiness;
}

export async function createWorkingVersion(
  projectId: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const response = await fetcher(`/api/datasets/${encodeURIComponent(uuid(projectId))}/versions`, {
    method: "POST",
    headers: { Accept: "application/json" },
  });
  const body = await responseBody(response);
  if (!response.ok) {
    throw requestError(response.status, body);
  }
  return uuid(record(body).id);
}

export function versionExportUrl(versionId: string, exportType: ProjectExportType): string {
  return `/api/dataset-versions/${encodeURIComponent(uuid(versionId))}/exports/${exportType}`;
}

export function trainingExportUrl(
  versionId: string,
  format: TrainingFormat,
  classes: ClassMode,
  split: SplitPercentages,
): string {
  const query = new URLSearchParams({ classes, split: `${split.train},${split.valid},${split.test}` });
  return `${versionExportUrl(versionId, format)}?${query.toString()}`;
}

// The same rules the export API applies, so a bad split never reaches the server.
export function splitProblem(split: SplitPercentages): string | null {
  const values = [split.train, split.valid, split.test];
  if (values.some((value) => !Number.isInteger(value) || value < 0 || value > 100)) {
    return "Use whole percentages from 0 to 100.";
  }
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total !== 100) {
    return `The split adds up to ${total}%; it must be 100%.`;
  }
  if (split.train === 0) {
    return "Training needs a share above 0%.";
  }
  return null;
}

function parseVersion(value: unknown): ProjectVersion {
  const version = record(value);
  const status = version.status;
  if (!isVersionStatus(status)) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  const snapshotAt = nullableDate(version.snapshot_at);
  const signoff = version.review_signoff === null
    ? null
    : parseSignoff(version.review_signoff);
  if (
    (status === "working" && (snapshotAt !== null || signoff !== null)) ||
    (status === "released" && (snapshotAt === null || signoff === null)) ||
    (status === "frozen" && (snapshotAt === null || signoff !== null))
  ) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  if (!Array.isArray(version.export_types)) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  const exportTypes = version.export_types.map((item) => {
    if (!EXPORT_TYPES.includes(item as ProjectExportType)) {
      throw new ProjectVersionsApiError(502, "invalid_response");
    }
    return item as ProjectExportType;
  });
  if (new Set(exportTypes).size !== exportTypes.length) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return {
    id: uuid(version.id),
    datasetId: uuid(version.dataset_id),
    parentVersionId: version.parent_version_id === null ? null : uuid(version.parent_version_id),
    createdAt: date(version.created_at),
    snapshotAt,
    status,
    imageCount: nonNegativeInteger(version.image_count),
    reviewSignoff: signoff,
    exportTypes,
  };
}

function parseSignoff(value: unknown): VersionReviewSignoff {
  const signoff = record(value);
  return {
    signedBy: requiredString(signoff.signed_by),
    signedAt: date(signoff.signed_at),
    reviewedAnnotationCount: nonNegativeInteger(signoff.reviewed_annotation_count),
    riskItemCount: nonNegativeInteger(signoff.risk_item_count),
    leftOutImageCount: nonNegativeInteger(signoff.left_out_image_count),
  };
}

function parseReadiness(data: Record<string, unknown>): ReleaseReadiness {
  const images = record(data.images);
  const previous = data.previous === null ? null : record(data.previous);
  return {
    images: {
      total: nonNegativeInteger(images.total),
      finished: nonNegativeInteger(images.finished),
    },
    boxes: nonNegativeInteger(data.boxes),
    productsWithoutSku: nonNegativeInteger(data.products_without_sku),
    minSkuBoxes: nonNegativeInteger(data.min_sku_boxes),
    skuCount: nonNegativeInteger(data.sku_count),
    scarceSkuCount: nonNegativeInteger(data.scarce_sku_count),
    skus: list(data.skus).map(parseReadinessSku),
    splits: list(data.splits).map(parseReadinessSplit),
    previous: previous && {
      boxes: nonNegativeInteger(previous.boxes),
      addedImages: nonNegativeInteger(previous.added_images),
      removedImages: nonNegativeInteger(previous.removed_images),
    },
  };
}

function parseReadinessSku(value: unknown): ReadinessSku {
  const sku = record(value);
  return {
    id: uuid(sku.sku_id),
    name: requiredString(sku.name),
    boxes: nonNegativeInteger(sku.boxes),
    previousBoxes: nonNegativeInteger(sku.previous_boxes),
  };
}

function parseReadinessSplit(value: unknown): ReadinessSplit {
  const split = record(value);
  const name = split.name;
  if (name !== "train" && name !== "valid" && name !== "test") {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return {
    name,
    images: nonNegativeInteger(split.images),
    boxes: nonNegativeInteger(split.boxes),
  };
}

function isVersionStatus(value: unknown): value is ProjectVersionStatus {
  return value === "working" || value === "released" || value === "frozen";
}

function requestError(status: number, value: unknown): ProjectVersionsApiError {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return new ProjectVersionsApiError(status, "request_failed");
  }
  const detail = (value as Record<string, unknown>).detail;
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    return new ProjectVersionsApiError(status, "request_failed");
  }
  const code = (detail as Record<string, unknown>).code;
  return new ProjectVersionsApiError(
    status,
    typeof code === "string" ? code : "request_failed",
  );
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return value;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return value;
}

function nonNegativeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return value;
}

function date(value: unknown): string {
  const parsed = requiredString(value);
  if (Number.isNaN(Date.parse(parsed))) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return parsed;
}

function nullableDate(value: unknown): string | null {
  return value === null ? null : date(value);
}

function uuid(value: unknown): string {
  const parsed = requiredString(value);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed)) {
    throw new ProjectVersionsApiError(502, "invalid_response");
  }
  return parsed;
}

function responseBody(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}
