import { useCallback, useEffect, useRef, useState } from "react";

import { AnnotationWorkspace } from "../canvas/AnnotationWorkspace";
import { isUuid, loadLiveFixture } from "../canvas/liveFixture";
import type { CanvasFixture } from "../canvas/model";
import { PHOTO_STAYS_OPEN } from "../canvas/saveFailure";
import type { SaveStatus } from "../canvas/useAnnotationAutosave";
import {
  loadReviewQueue,
  ReviewApiError,
  signOffReview,
  submitReviewDecision,
  type ReviewItem,
  type ReviewQueue,
} from "./api";
import { SkuLineupPanel } from "./SkuLineupPanel";
import { UnfinishedPhotos } from "./UnfinishedPhotos";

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
  const [selected, setSelected] = useState<ReviewItem | null>(null);
  const [fixture, setFixture] = useState<CanvasFixture | null>(null);
  // Remounts the canvas each time an item opens, because it picks its box on mount.
  const [openCount, setOpenCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const flushRef = useRef<(() => Promise<boolean>) | null>(null);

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
  async function afterSaving(action: () => Promise<void>) {
    setBusy(true);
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
    try {
      const loaded = await loadReviewQueue(datasetVersionId);
      setQueue(loaded);
      setError(null);
      const next =
        loaded.items.find((item) => item.annotationId === preferredAnnotationId) ??
        loaded.items[0] ??
        null;
      await openItem(next);
    } catch (requestError) {
      setError(reviewErrorMessage(requestError));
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
        const loadedFixture = first ? await loadLiveFixture(first.imageId) : null;
        if (active) {
          setQueue(loaded);
          setSelected(first);
          setFixture(loadedFixture);
          setError(null);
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

  async function selectItem(item: ReviewItem) {
    try {
      await openItem(item);
      setError(null);
    } catch {
      setError("Review image unavailable");
    }
  }

  async function decide(decision: "approve" | "flag") {
    if (!datasetVersionId || !selected) {
      return;
    }
    try {
      await submitReviewDecision(datasetVersionId, selected, decision);
      await refreshQueue(null);
    } catch {
      setError("Review item changed. Refresh and try again.");
    }
  }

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

  const lineupSkuId = assignedSkuId(fixture, selected);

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
        <p className="review-guidance">
          Correct boxes in the canvas, then refresh. Approve or flag the exact saved
          revision.
        </p>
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
        <div className="review-list">
          {queue?.items.map((item, index) => (
            <button
              type="button"
              className={`review-item ${selected?.annotationId === item.annotationId ? "is-selected" : ""}`}
              key={item.annotationId}
              onClick={() => void afterSaving(() => selectItem(item))}
              disabled={busy}
            >
              <span className="review-rank">{index + 1}</span>
              <span className="review-item-copy">
                <strong>{item.imageName}</strong>
                <span>Risk score {item.riskScore}</span>
                <span className="review-reasons">
                  {item.riskReasons.map((reason) => (
                    <span key={reason.code}>{reason.label}</span>
                  ))}
                </span>
              </span>
            </button>
          ))}
          {queue && queue.items.length === 0 && (
            <p className="review-cleared">
              {queue.status === "signed" ? "Snapshot review is signed." : "No blocking review items remain."}
            </p>
          )}
        </div>
        {selected && (
          <div className="review-actions">
            <button type="button" onClick={() => void afterSaving(() => decide("flag"))} disabled={busy}>
              Flag
            </button>
            <button
              type="button"
              className="primary-action"
              onClick={() => void afterSaving(() => decide("approve"))}
              disabled={busy}
            >
              Approve revision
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

function signOffErrorMessage(error: unknown): string {
  if (error instanceof ReviewApiError && error.code === "review_signoff_unfinished") {
    return "The unfinished photos changed, so nothing was signed. Check them and try again.";
  }
  return "Snapshot sign-off failed";
}

// The review item does not carry its SKU, but the photo's saved annotations do. The
// fixed id of the Unknown placeholder SKU fails isUuid, and it names no product to compare.
function assignedSkuId(fixture: CanvasFixture | null, item: ReviewItem | null): string | null {
  if (!fixture || !item) {
    return null;
  }
  const box = fixture.annotations.find((annotation) => annotation.serverId === item.annotationId);
  if (!box || box.classType !== "product" || !box.skuId || !isUuid(box.skuId)) {
    return null;
  }
  return box.skuId;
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
