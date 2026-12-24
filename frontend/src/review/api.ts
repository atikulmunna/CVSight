import { isAnnotationClass, skuLabel, type AnnotationClass } from "../canvas/model";

// The most boxes the server approves in one request.
export const MAX_BULK_APPROVALS = 500;

export type ReviewRiskCode =
  | "annotation_flagged"
  | "hard_pair_confusion"
  | "consistency_conflict"
  | "low_agreement"
  | "propagated_origin"
  | "unknown_status"
  | "manual_flag";

export type ReviewRiskReason = {
  code: ReviewRiskCode;
  label: string;
  weight: number;
  blocking: true;
};

export type ReviewItem = {
  annotationId: string;
  annotationRevision: number;
  imageId: string;
  imageName: string;
  imageUrl: string;
  classType: AnnotationClass;
  skuId: string | null;
  skuName: string | null;
  riskScore: number;
  riskReasons: ReviewRiskReason[];
  // Flagged boxes and hard pairs, which a bulk approval refuses.
  needsOwnDecision: boolean;
  resolved: boolean;
};

export type ReviewSignoff = {
  datasetVersionId: string;
  signedBy: string;
  signedAt: string;
  reviewedAnnotationCount: number;
  riskItemCount: number;
  leftOutImageCount: number;
};

export type UnfinishedImage = {
  imageId: string;
  imageName: string;
};

export type ReviewQueue = {
  datasetVersionId: string;
  status: "open" | "signed";
  totalRiskItems: number;
  unresolvedCount: number;
  resolvedCount: number;
  imageCount: number;
  unfinishedImageCount: number;
  // Only the first few; the count covers all of them.
  unfinishedImages: UnfinishedImage[];
  items: ReviewItem[];
  signoff: ReviewSignoff | null;
};

export type SkuLineupReference = {
  id: string;
  fileName: string;
  thumbnailUrl: string;
};

export type SkuLineupItem = {
  annotationId: string;
  revision: number;
  imageId: string;
  imageName: string;
  cropUrl: string;
};

export type SkuLineup = {
  skuId: string;
  skuName: string;
  references: SkuLineupReference[];
  items: SkuLineupItem[];
  truncated: boolean;
};

type Fetcher = typeof fetch;

export class ReviewApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super("review request failed");
  }
}

export async function loadReviewQueue(
  datasetVersionId: string,
  fetcher: Fetcher = fetch,
): Promise<ReviewQueue> {
  requireUuid(datasetVersionId);
  const response = await fetcher(
    `/api/dataset-versions/${encodeURIComponent(datasetVersionId)}/review-queue`,
    { headers: { Accept: "application/json" } },
  );
  const body = await responseBody(response);
  if (!response.ok) {
    throw requestError(response.status, body);
  }
  return parseQueue(body);
}

export async function submitReviewDecision(
  datasetVersionId: string,
  item: ReviewItem,
  decision: "approve" | "flag",
  fetcher: Fetcher = fetch,
): Promise<void> {
  requireUuid(datasetVersionId);
  requireUuid(item.annotationId);
  const response = await fetcher(
    `/api/dataset-versions/${encodeURIComponent(datasetVersionId)}` +
      `/review-items/${encodeURIComponent(item.annotationId)}/decision`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expected_revision: item.annotationRevision,
        decision,
        note: null,
      }),
    },
  );
  const body = await responseBody(response);
  if (!response.ok) {
    throw requestError(response.status, body);
  }
}

// Approves every box at the revision the reviewer saw, or none when one of them changed.
export async function approveReviewItems(
  datasetVersionId: string,
  items: ReviewItem[],
  fetcher: Fetcher = fetch,
): Promise<void> {
  requireUuid(datasetVersionId);
  const response = await fetcher(
    `/api/dataset-versions/${encodeURIComponent(datasetVersionId)}/review-items/bulk-approval`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        items: items.map((item) => ({
          annotation_id: item.annotationId,
          expected_revision: item.annotationRevision,
        })),
      }),
    },
  );
  const body = await responseBody(response);
  if (!response.ok) {
    throw requestError(response.status, body);
  }
}

// The count is the number of unfinished photos the reviewer saw and chose to leave out.
// The server refuses it when that number has changed since.
export async function signOffReview(
  datasetVersionId: string,
  leftOutImageCount: number,
  fetcher: Fetcher = fetch,
): Promise<ReviewSignoff> {
  requireUuid(datasetVersionId);
  const response = await fetcher(
    `/api/dataset-versions/${encodeURIComponent(datasetVersionId)}/review-signoff`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ left_out_image_count: leftOutImageCount }),
    },
  );
  const body = await responseBody(response);
  if (!response.ok) {
    throw requestError(response.status, body);
  }
  return parseSignoff(body);
}

export async function loadSkuLineup(
  datasetVersionId: string,
  skuId: string,
  fetcher: Fetcher = fetch,
): Promise<SkuLineup> {
  requireUuid(datasetVersionId);
  requireUuid(skuId);
  const response = await fetcher(
    `/api/dataset-versions/${encodeURIComponent(datasetVersionId)}/sku-lineup` +
      `?sku_id=${encodeURIComponent(skuId)}`,
    { headers: { Accept: "application/json" } },
  );
  const body = await responseBody(response);
  if (!response.ok) {
    throw requestError(response.status, body);
  }
  return parseLineup(body);
}

export function reviewItemLabel(item: ReviewItem): string {
  return skuLabel({ ...item, sku: item.skuName ?? "" });
}

// A crop of the exact revision under review, so it matches what the reviewer decides on.
export function reviewItemCropUrl(item: ReviewItem): string {
  return (
    `/api/annotations/${encodeURIComponent(item.annotationId)}/crop` +
    `?revision=${item.annotationRevision}`
  );
}

function parseLineup(value: unknown): SkuLineup {
  const data = record(value);
  const sku = record(data.sku);
  if (!Array.isArray(sku.reference_images) || !Array.isArray(data.items)) {
    throw new ReviewApiError(502, "invalid_response");
  }
  return {
    skuId: uuid(sku.id),
    skuName: requiredString(sku.name),
    references: sku.reference_images.map(parseLineupReference),
    items: data.items.map(parseLineupItem),
    truncated: requiredBoolean(data.truncated),
  };
}

function parseLineupReference(value: unknown): SkuLineupReference {
  const data = record(value);
  return {
    id: uuid(data.id),
    fileName: requiredString(data.original_filename),
    thumbnailUrl: safeApiPath(data.thumbnail_url),
  };
}

function parseLineupItem(value: unknown): SkuLineupItem {
  const data = record(value);
  return {
    annotationId: uuid(data.annotation_id),
    revision: positiveInteger(data.revision),
    imageId: uuid(data.image_id),
    imageName: requiredString(data.image_name),
    cropUrl: safeApiPath(data.crop_url),
  };
}

function parseQueue(value: unknown): ReviewQueue {
  const data = record(value);
  const items = data.items;
  if (!Array.isArray(items) || !Array.isArray(data.unfinished_images)) {
    throw new ReviewApiError(502, "invalid_response");
  }
  return {
    datasetVersionId: uuid(data.dataset_version_id),
    status: queueStatus(data.status),
    totalRiskItems: nonNegativeInteger(data.total_risk_items),
    unresolvedCount: nonNegativeInteger(data.unresolved_count),
    resolvedCount: nonNegativeInteger(data.resolved_count),
    imageCount: nonNegativeInteger(data.image_count),
    unfinishedImageCount: nonNegativeInteger(data.unfinished_image_count),
    unfinishedImages: data.unfinished_images.map(parseUnfinishedImage),
    items: items.map(parseItem),
    signoff: data.signoff === null ? null : parseSignoff(data.signoff),
  };
}

function parseUnfinishedImage(value: unknown): UnfinishedImage {
  const data = record(value);
  return { imageId: uuid(data.image_id), imageName: requiredString(data.image_name) };
}

function parseItem(value: unknown): ReviewItem {
  const data = record(value);
  if (!Array.isArray(data.risk_reasons) || !isAnnotationClass(data.class_type)) {
    throw new ReviewApiError(502, "invalid_response");
  }
  return {
    annotationId: uuid(data.annotation_id),
    annotationRevision: positiveInteger(data.annotation_revision),
    imageId: uuid(data.image_id),
    imageName: requiredString(data.image_name),
    imageUrl: safeApiPath(data.image_url),
    classType: data.class_type,
    // The Unknown placeholder SKU has a fixed id that is not a regular UUID.
    skuId: data.sku_id === null ? null : requiredString(data.sku_id),
    skuName: data.sku_name === null ? null : requiredString(data.sku_name),
    riskScore: nonNegativeInteger(data.risk_score),
    riskReasons: data.risk_reasons.map(parseReason),
    needsOwnDecision: requiredBoolean(data.needs_own_decision),
    resolved: requiredBoolean(data.resolved),
  };
}

function parseReason(value: unknown): ReviewRiskReason {
  const data = record(value);
  const code = requiredString(data.code);
  if (!isRiskCode(code) || data.blocking !== true) {
    throw new ReviewApiError(502, "invalid_response");
  }
  return {
    code,
    label: requiredString(data.label),
    weight: nonNegativeInteger(data.weight),
    blocking: true,
  };
}

function parseSignoff(value: unknown): ReviewSignoff {
  const data = record(value);
  return {
    datasetVersionId: uuid(data.dataset_version_id),
    signedBy: requiredString(data.signed_by),
    signedAt: requiredString(data.signed_at),
    reviewedAnnotationCount: nonNegativeInteger(data.reviewed_annotation_count),
    riskItemCount: nonNegativeInteger(data.risk_item_count),
    leftOutImageCount: nonNegativeInteger(data.left_out_image_count),
  };
}

function isRiskCode(value: string): value is ReviewRiskCode {
  return [
    "annotation_flagged",
    "hard_pair_confusion",
    "consistency_conflict",
    "low_agreement",
    "propagated_origin",
    "unknown_status",
    "manual_flag",
  ].includes(value);
}

function requestError(status: number, value: unknown): ReviewApiError {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return new ReviewApiError(status, "request_failed");
  }
  const detail = (value as Record<string, unknown>).detail;
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    return new ReviewApiError(status, "request_failed");
  }
  const code = (detail as Record<string, unknown>).code;
  return new ReviewApiError(status, typeof code === "string" ? code : "request_failed");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ReviewApiError(502, "invalid_response");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new ReviewApiError(502, "invalid_response");
  }
  return value;
}

function requiredBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new ReviewApiError(502, "invalid_response");
  }
  return value;
}

function nonNegativeInteger(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new ReviewApiError(502, "invalid_response");
  }
  return value as number;
}

function positiveInteger(value: unknown): number {
  const parsed = nonNegativeInteger(value);
  if (parsed < 1) {
    throw new ReviewApiError(502, "invalid_response");
  }
  return parsed;
}

function uuid(value: unknown): string {
  const parsed = requiredString(value);
  requireUuid(parsed);
  return parsed;
}

function requireUuid(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ReviewApiError(400, "invalid_id");
  }
}

function safeApiPath(value: unknown): string {
  const parsed = requiredString(value);
  if (!parsed.startsWith("/api/") || parsed.includes("\\")) {
    throw new ReviewApiError(502, "invalid_response");
  }
  return parsed;
}

function queueStatus(value: unknown): "open" | "signed" {
  if (value !== "open" && value !== "signed") {
    throw new ReviewApiError(502, "invalid_response");
  }
  return value;
}

function responseBody(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}
