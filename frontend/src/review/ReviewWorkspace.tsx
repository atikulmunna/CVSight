import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AnnotationWorkspace } from "../canvas/AnnotationWorkspace";
import { isUuid, loadLiveFixture } from "../canvas/liveFixture";
import { boxPositions, type CanvasFixture } from "../canvas/model";
import { PHOTO_STAYS_OPEN } from "../canvas/saveFailure";
import type { SaveStatus } from "../canvas/useAnnotationAutosave";
import { counted } from "../counted";
import {
  approveReviewItems,
  loadReviewQueue,
  ReviewApiError,
  signOffReview,
  submitReviewDecision,
  type ReviewItem,
  type ReviewQueue,
} from "./api";
import { filterQueue, NO_FILTER, type QueueFilter } from "./queueFilter";
import { QueueFilters } from "./QueueFilters";
import { ReviewItemCard } from "./ReviewItemCard";
import { SkuLineupPanel } from "./SkuLineupPanel";
import { UnfinishedPhotos } from "./UnfinishedPhotos";
import { useReviewKeys, type ReviewCommand } from "./useReviewKeys";

const PHOTO_UNAVAILABLE = "Review image unavailable";

type ReviewWorkspaceProps = {
  datasetVersionId: string | null;
  // Links the unfinished photos to their project; a bare version URL has none.
  datasetId?: string | null;
  // Hands the app a way to save the canvas edits before it leaves the review.
  onSaveReady?: (save: () => Promise<boolean>) => void;
};

export function ReviewWorkspace({
  datasetVersionId,
  datasetId = null,
  onSaveReady,
}: ReviewWorkspaceProps) {
  const [queue, setQueue] = useState<ReviewQueue | null>(null);
  const [filter, setFilter] = useState<QueueFilter>(NO_FILTER);
  const [selected, setSelected] = useState<ReviewItem | null>(null);
  const [fixture, setFixture] = useState<CanvasFixture | null>(null);
  // Remounts the canvas each time an item opens, because it picks its box on mount.
  const [openCount, setOpenCount] = useState(0);
  // Lives here because the canvas starts over with every item.
  const [boxListShown, setBoxListShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const flushRef = useRef<(() => Promise<boolean>) | null>(null);

  const filtered = useMemo(() => filterQueue(queue?.items ?? [], filter), [queue, filter]);
  const { shown } = filtered;

  const handleSaveStateChange = useCallback(
    (status: SaveStatus, flush: () => Promise<boolean>) => {
      flushRef.current = flush;
      if (status === "saved") {
        setError((current) => (current === PHOTO_STAYS_OPEN ? null : current));
      }
    },
    [],
  );

  const saveEdits = useCallback(async (): Promise<boolean> => {
    const saved = (await flushRef.current?.()) ?? true;
    if (!saved) {
      setError(PHOTO_STAYS_OPEN);
    }
    return saved;
  }, []);

  useEffect(() => onSaveReady?.(saveEdits), [onSaveReady, saveEdits]);

  // Every action here replaces the canvas or judges what is saved, so edits go first.
  async function afterSaving(action: () => Promise<unknown>) {
    setBusy(true);
    setNotice(null);
    if (await saveEdits()) {
      await action();
    }
    setBusy(false);
  }

  // The item and its photo change together, so the canvas never shows one with the other.
  async function openItem(item: ReviewItem | null) {
    const loaded = item ? await loadLiveFixture(item.imageId) : null;
    setSelected(item);
    setFixture(loaded);
    setOpenCount((count) => count + 1);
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
      setError(reviewErrorMessage(requestError));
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
          setError(reviewErrorMessage(requestError));
        }
      }
    }
    void loadInitialQueue();
    return () => {
      active = false;
    };
  }, [datasetVersionId]);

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

  // The item at a distance from the open one, in the order shown.
  function neighbour(distance: number): ReviewItem | undefined {
    const index = shown.findIndex((item) => item.annotationId === selected?.annotationId);
    return shown[index + distance];
  }

  async function decide(decision: "approve" | "flag") {
    if (!datasetVersionId || !selected) {
      return;
    }
    const next = neighbour(1) ?? neighbour(-1);
    try {
      await submitReviewDecision(datasetVersionId, selected, decision);
      await refreshQueue(next?.annotationId ?? null);
    } catch (requestError) {
      setError(decisionErrorMessage(requestError));
    }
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

  async function approveTogether(items: ReviewItem[]) {
    try {
      await approveReviewItems(datasetVersionId!, items);
      await refreshQueue();
      setNotice(`${counted(items.length, "box", "boxes")} approved.`);
    } catch (requestError) {
      await refreshQueue();
      setError(bulkErrorMessage(requestError));
    }
  }

  function runCommand(command: ReviewCommand) {
    if (busy || !selected) {
      return;
    }
    if (command === "approve" || command === "flag") {
      void afterSaving(() => decide(command));
      return;
    }
    const next = neighbour(command === "next" ? 1 : -1);
    if (next) {
      void afterSaving(() => selectItem(next));
    }
  }
  useReviewKeys(runCommand);

  async function signOff(leftOutImageCount = 0) {
    if (!datasetVersionId || !queue || queue.unresolvedCount > 0) {
      return;
    }
    try {
      await signOffReview(datasetVersionId, leftOutImageCount);
      await refreshQueue();
    } catch (requestError) {
      await refreshQueue();
      setError(signOffErrorMessage(requestError));
    }
  }

  const positions = useMemo(() => boxPositions(fixture?.annotations ?? []), [fixture]);
  const lineupSkuId = assignedSkuId(selected);

  if (!datasetVersionId) {
    return (
      <section className="review-empty">
        <h1>Open a dataset review</h1>
        <p>Add a dataset version to the URL with <code>?version=&lt;uuid&gt;</code>.</p>
      </section>
    );
  }

  return (
    <section className="review-workspace">
      <aside className="review-panel">
        <div className="review-heading">
          <h2>Quality review</h2>
          <span className="review-count">{queue?.unresolvedCount ?? 0}</span>
        </div>
        <div className="review-guidance">
          <p>
            Correct boxes in the canvas, then refresh. Approve or flag the exact saved
            revision.
          </p>
          <button
            type="button"
            className="review-list-toggle"
            aria-expanded={boxListShown}
            onClick={() => setBoxListShown(!boxListShown)}
          >
            {boxListShown ? "Hide box list" : "Show box list"}
          </button>
        </div>
        <div className="review-toolbar">
          <button type="button" onClick={() => void afterSaving(refreshQueue)} disabled={busy}>
            Refresh queue
          </button>
          <button
            type="button"
            className="primary-action"
            onClick={() => void afterSaving(signOff)}
            disabled={busy || !readyForSignOff(queue)}
          >
            {queue?.status === "signed" ? "Snapshot signed" : "Sign off snapshot"}
          </button>
        </div>
        {error && <p className="review-error">{error}</p>}
        {notice && (
          <p className="review-notice" role="status">
            {notice}
          </p>
        )}
        {queue && queue.unfinishedImageCount > 0 && (
          <UnfinishedPhotos
            // A new count needs a new confirmation.
            key={queue.unfinishedImageCount}
            queue={queue}
            datasetId={datasetId}
            busy={busy}
            onLeaveOut={() => void afterSaving(() => signOff(queue.unfinishedImageCount))}
          />
        )}
        <QueueFilters
          queue={filtered}
          openCount={openCount}
          busy={busy}
          onChange={(wanted) => void afterSaving(() => changeFilter(wanted))}
          onApprove={(items) => void afterSaving(() => approveTogether(items))}
        />
        {/* A new filter starts the list over, scrolled to the open item. */}
        <div
          className="review-list"
          key={`${filtered.filter.reason}:${filtered.filter.sku}`}
        >
          {shown.map((item, index) => (
            <ReviewItemCard
              key={item.annotationId}
              item={item}
              rank={index + 1}
              position={positions.get(item.annotationId)}
              selected={selected?.annotationId === item.annotationId}
              disabled={busy}
              onSelect={() => void afterSaving(() => selectItem(item))}
            />
          ))}
          {queue && queue.items.length === 0 && (
            <p className="review-cleared">
              {queue.status === "signed" ? "Snapshot review is signed." : "No blocking review items remain."}
            </p>
          )}
        </div>
        {selected && (
          <div className="review-actions">
            <button
              type="button"
              aria-keyshortcuts="X"
              onClick={() => runCommand("flag")}
              disabled={busy}
            >
              Flag <kbd aria-hidden="true">X</kbd>
            </button>
            <button
              type="button"
              className="primary-action"
              aria-keyshortcuts="Y"
              onClick={() => runCommand("approve")}
              disabled={busy}
            >
              Approve revision <kbd aria-hidden="true">Y</kbd>
            </button>
          </div>
        )}
        {selected && lineupSkuId && (
          <SkuLineupPanel
            key={`${lineupSkuId}:${selected.annotationId}:${selected.annotationRevision}`}
            datasetVersionId={datasetVersionId}
            skuId={lineupSkuId}
            item={selected}
          />
        )}
      </aside>
      <div className="review-canvas">
        {fixture ? (
          <AnnotationWorkspace
            fixture={fixture}
            mode="verify"
            openOnAnnotationId={selected?.annotationId}
            hideBoxList={!boxListShown}
            locked={busy}
            besideReviewQueue
            onSaveStateChange={handleSaveStateChange}
            key={openCount}
          />
        ) : (
          <div className="review-canvas-empty">
            {busy ? "Loading review item..." : "Select a review item"}
          </div>
        )}
      </div>
    </section>
  );
}

function readyForSignOff(queue: ReviewQueue | null): boolean {
  return (
    queue !== null &&
    queue.status === "open" &&
    queue.unresolvedCount === 0 &&
    queue.unfinishedImageCount === 0
  );
}

function decisionErrorMessage(error: unknown): string {
  if (
    error instanceof ReviewApiError &&
    (error.code === "stale_revision" || error.code === "review_item_not_found")
  ) {
    return "This box changed after the queue was loaded. Refresh the queue and decide again.";
  }
  return "The decision could not be saved. Try again.";
}

function bulkErrorMessage(error: unknown): string {
  if (error instanceof ReviewApiError && (error.status === 409 || error.status === 404)) {
    return "Some of these boxes changed, so none were approved. Check the list and try again.";
  }
  return "The boxes could not be approved. Try again.";
}

function signOffErrorMessage(error: unknown): string {
  if (error instanceof ReviewApiError && error.code === "review_signoff_unfinished") {
    return "The unfinished photos changed, so nothing was signed. Check them and try again.";
  }
  return "Snapshot sign-off failed";
}

// The fixed id of the Unknown placeholder SKU fails isUuid, and it names no product to compare.
function assignedSkuId(item: ReviewItem | null): string | null {
  if (item?.classType !== "product" || !item.skuId || !isUuid(item.skuId)) {
    return null;
  }
  return item.skuId;
}

function reviewErrorMessage(error: unknown): string {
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
