import { useEffect, useMemo, useState } from "react";

import { loadLiveFixture } from "../canvas/liveFixture";
import type { CanvasFixture } from "../canvas/model";
import { loadReviewQueue, ReviewApiError, type ReviewItem, type ReviewQueue } from "./api";
import { filterQueue, NO_FILTER, type QueueFilter } from "./queueFilter";

const PHOTO_UNAVAILABLE = "Review image unavailable";

// The queue of a dataset version as filtered, and the item that is open with its photo.
export function useReviewQueue(datasetVersionId: string | null) {
  const [queue, setQueue] = useState<ReviewQueue | null>(null);
  const [filter, setFilter] = useState<QueueFilter>(NO_FILTER);
  const [selected, setSelected] = useState<ReviewItem | null>(null);
  const [fixture, setFixture] = useState<CanvasFixture | null>(null);
  // Counts the items opened, because the canvas picks its box only when it mounts.
  const [openCount, setOpenCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const filtered = useMemo(() => filterQueue(queue?.items ?? [], filter), [queue, filter]);

  useEffect(() => {
    if (!datasetVersionId) {
      return;
    }
    let active = true;
    async function loadInitialQueue() {
      try {
        const loaded = await loadReviewQueue(datasetVersionId!);
        const first = loaded.items[0] ?? null;
        const photo = first && (await loadLiveFixture(first.imageId).catch(() => null));
        if (active) {
          setQueue(loaded);
          setSelected(photo && first);
          setFixture(photo);
          setError(first && !photo ? PHOTO_UNAVAILABLE : null);
        }
      } catch (requestError) {
        if (active) {
          setError(queueErrorMessage(requestError));
        }
      }
    }
    void loadInitialQueue();
    return () => {
      active = false;
    };
  }, [datasetVersionId]);

  // The item and its photo change together, so the canvas never shows one with the other.
  async function openItem(item: ReviewItem | null) {
    const loaded = item ? await loadLiveFixture(item.imageId) : null;
    setSelected(item);
    setFixture(loaded);
    setOpenCount((count) => count + 1);
  }

  // Keeps the open item and says so when the photo cannot load.
  async function selectItem(item: ReviewItem | null): Promise<boolean> {
    try {
      await openItem(item);
      setError(null);
      return true;
    } catch {
      setError(PHOTO_UNAVAILABLE);
      return false;
    }
  }

  async function refreshQueue(
    preferredAnnotationId: string | null = selected?.annotationId ?? null,
  ) {
    if (!datasetVersionId) {
      return;
    }
    let loaded: ReviewQueue;
    try {
      loaded = await loadReviewQueue(datasetVersionId);
    } catch (requestError) {
      setError(queueErrorMessage(requestError));
      return;
    }
    setQueue(loaded);
    const candidates = filterQueue(loaded.items, filter).shown;
    const next =
      candidates.find((item) => item.annotationId === preferredAnnotationId) ??
      candidates[0] ??
      null;
    if (!(await selectItem(next))) {
      // The item that was open may have left the queue, so no decision can land on it.
      await openItem(null);
    }
  }

  // The item at a distance from the open one, in the order shown.
  function neighbour(distance: number): ReviewItem | undefined {
    const index = filtered.shown.findIndex(
      (item) => item.annotationId === selected?.annotationId,
    );
    return filtered.shown[index + distance];
  }

  // The open item always stays one of those shown, because decisions act on it.
  async function changeFilter(wanted: QueueFilter) {
    const matching = filterQueue(queue?.items ?? [], wanted).shown;
    const keepsOpenItem = matching.some(
      (item) => item.annotationId === selected?.annotationId,
    );
    if (keepsOpenItem || (await selectItem(matching[0]!))) {
      setFilter(wanted);
    }
  }

  return {
    queue,
    filtered,
    selected,
    fixture,
    openCount,
    error,
    setError,
    selectItem,
    refreshQueue,
    neighbour,
    changeFilter,
  };
}

function queueErrorMessage(error: unknown): string {
  if (!(error instanceof ReviewApiError)) {
    return "Review queue unavailable";
  }
  if (error.code === "invalid_id") {
    return "The dataset version in the URL is invalid.";
  }
  if (error.code === "dataset_version_not_found") {
    return "That dataset version does not exist in the local database.";
  }
  if (error.code === "review_version_frozen") {
    return "That snapshot was frozen before QA sign-off and cannot be reviewed here.";
  }
  return "Review queue unavailable";
}
