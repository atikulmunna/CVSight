import { summarizeQueue, type QueueSummary } from "../jobs/queueSummary";
import { loadProjectImages, ProjectImageApiError } from "./imagesApi";
import { loadModelDeployment } from "./modelsApi";

const PAGE_SIZE = 250;

// One key per version and promoted detector: repeated clicks find the jobs already
// queued instead of adding duplicate proposals, and promoting a different detector lets
// photos that are still unlabeled be tried again.
export function prelabelKey(versionId: string, detectorEntryId: string): string {
  return `ui-prelabel:${versionId}:${detectorEntryId}`;
}

export async function prelabelUnlabeledImages(
  projectId: string,
  versionId: string,
  fetcher: typeof fetch = fetch,
): Promise<QueueSummary> {
  // Only the promoted detector may pre-label, so without one nothing would be stored.
  const deployment = await loadModelDeployment("known_sku_detector", fetcher);
  if (!deployment) {
    throw new ProjectImageApiError(409, "no_promoted_detector");
  }
  const imageIds: string[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await loadProjectImages(projectId, versionId, "unlabeled", offset, PAGE_SIZE, fetcher);
    imageIds.push(...page.images.map((image) => image.id));
    if (page.images.length < PAGE_SIZE || imageIds.length >= page.total) {
      break;
    }
  }
  const outcomes: Array<Record<string, unknown>> = [];
  for (let start = 0; start < imageIds.length; start += PAGE_SIZE) {
    const response = await fetcher("/api/prelabels/batch", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        image_ids: imageIds.slice(start, start + PAGE_SIZE),
        idempotency_key: prelabelKey(versionId, deployment.active.id),
      }),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      throw new ProjectImageApiError(response.status, errorCode(body));
    }
    outcomes.push(...items(body));
  }
  return summarizeQueue(outcomes);
}

export async function liveWorkerCount(fetcher: typeof fetch = fetch): Promise<number> {
  const response = await fetcher("/api/workers/health", {
    headers: { Accept: "application/json" },
  });
  const body: unknown = await response.json().catch(() => null);
  if (!body || typeof body !== "object" || !Array.isArray((body as Record<string, unknown>).workers)) {
    throw new ProjectImageApiError(response.status, errorCode(body));
  }
  return ((body as Record<string, unknown>).workers as unknown[]).filter(
    (worker) => worker && typeof worker === "object" && (worker as Record<string, unknown>).stale === false,
  ).length;
}

function items(value: unknown): Array<Record<string, unknown>> {
  const list = value && typeof value === "object" ? (value as Record<string, unknown>).items : null;
  if (!Array.isArray(list)) {
    throw new ProjectImageApiError(502, "invalid_response");
  }
  return list.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

function errorCode(value: unknown): string {
  const detail = value && typeof value === "object" ? (value as Record<string, unknown>).detail : null;
  const code = detail && typeof detail === "object" ? (detail as Record<string, unknown>).code : null;
  return typeof code === "string" ? code : "request_failed";
}
