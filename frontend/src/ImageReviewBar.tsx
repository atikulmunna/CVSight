import type { SaveStatus } from "./canvas/useAnnotationAutosave";
import { reviewButtonState } from "./imageReview";
import { Link } from "./Link";

type ImageReviewBarProps = {
  photoName: string;
  busy: boolean;
  reviewed: boolean;
  unresolvedCount: number;
  saveStatus: SaveStatus;
  error: string | null;
  place?: { position: number; total: number } | null;
  previousPath: string | null;
  nextPath: string | null;
  onOpen: (path: string) => void;
  onMarkReviewed: () => void;
};

export function ImageReviewBar({
  photoName,
  busy,
  reviewed,
  unresolvedCount,
  saveStatus,
  error,
  place,
  previousPath,
  nextPath,
  onOpen,
  onMarkReviewed,
}: ImageReviewBarProps) {
  const review = reviewButtonState(
    { reviewed, busy, unresolvedCount, saveStatus },
    nextPath ? "Mark reviewed and next" : "Mark reviewed",
  );
  return (
    <section className="image-review-bar" aria-label="Image review">
      <strong title={photoName}>{photoName}</strong>
      {error ? (
        <p className="image-review-error" role="alert">{error}</p>
      ) : (
        <p>
          {reviewed
            ? "Reviewed. Changing a box reopens it."
            : "Decide every box, then mark the photo reviewed."}
        </p>
      )}
      {place && (
        <div className="image-review-nav">
          <NeighborLink label="Previous" path={previousPath} busy={busy} onOpen={onOpen} />
          <span aria-label="Photo position">
            {place.position} of {place.total}
          </span>
          <NeighborLink label="Next" path={nextPath} busy={busy} onOpen={onOpen} />
        </div>
      )}
      <button
        type="button"
        className="primary-action"
        onClick={onMarkReviewed}
        disabled={!review.enabled}
      >
        {review.label}
      </button>
    </section>
  );
}

function NeighborLink({
  label,
  path,
  busy,
  onOpen,
}: {
  label: string;
  path: string | null;
  busy: boolean;
  onOpen: (path: string) => void;
}) {
  if (!path) {
    return <button type="button" disabled>{label}</button>;
  }
  return (
    <Link
      className="button-link"
      href={path}
      aria-disabled={busy || undefined}
      onFollow={() => {
        if (!busy) {
          onOpen(path);
        }
      }}
    >
      {label}
    </Link>
  );
}
