import { useState } from "react";

import type { ReviewQueue } from "./api";

// Sign-off stops while photos are unfinished. The reviewer finishes them, or leaves them
// out of this release once the risk queue is clear.
export function UnfinishedPhotos({
  queue,
  datasetId,
  busy,
  onLeaveOut,
}: {
  queue: ReviewQueue;
  datasetId: string | null;
  busy: boolean;
  onLeaveOut: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const count = queue.unfinishedImageCount;
  const photos = `${count} ${count === 1 ? "photo" : "photos"}`;
  const unlistedCount = count - queue.unfinishedImages.length;
  const queueIsClear = queue.unresolvedCount === 0;
  const canLeaveOut = queueIsClear && count < queue.imageCount;

  return (
    <details className="review-unfinished" open={queueIsClear}>
      <summary>{`${count} unfinished ${count === 1 ? "photo" : "photos"}`}</summary>
      <p>
        {canLeaveOut
          ? "Mark each photo reviewed, or leave them out of this release."
          : "Mark each photo reviewed before sign-off."}
      </p>
      <ul>
        {queue.unfinishedImages.map((image) => (
          <li key={image.imageId}>
            {datasetId ? (
              <a href={annotateUrl(datasetId, image.imageId)}>{image.imageName}</a>
            ) : (
              image.imageName
            )}
          </li>
        ))}
        {unlistedCount > 0 && <li>{`and ${unlistedCount} more`}</li>}
      </ul>
      {canLeaveOut && !confirming && (
        <button type="button" onClick={() => setConfirming(true)} disabled={busy}>
          {`Leave ${photos} out and sign off`}
        </button>
      )}
      {canLeaveOut && confirming && (
        <>
          <p>
            {`This release will be signed without ${photos}, and that cannot be undone. `}
            They stay in the project for the next version.
          </p>
          <div className="review-unfinished-actions">
            <button type="button" onClick={() => setConfirming(false)} disabled={busy}>
              Cancel
            </button>
            <button type="button" className="primary-action" onClick={onLeaveOut} disabled={busy}>
              {`Sign off without ${photos}`}
            </button>
          </div>
        </>
      )}
    </details>
  );
}

function annotateUrl(datasetId: string, imageId: string): string {
  return `/projects/${encodeURIComponent(datasetId)}/annotate/${encodeURIComponent(imageId)}`;
}
