import { useState } from "react";

import { counted } from "../counted";
import { MAX_BULK_APPROVALS, type ReviewItem } from "./api";

type BulkApprovalProps = {
  shown: ReviewItem[];
  busy: boolean;
  onApprove: (items: ReviewItem[]) => void;
};

// Approves a filtered group at once. Flagged boxes and hard pairs stay in the queue for a
// decision of their own.
export function BulkApproval({ shown, busy, onApprove }: BulkApprovalProps) {
  const [confirming, setConfirming] = useState(false);
  const approvable = shown.filter((item) => !item.needsOwnDecision);
  const batch = approvable.slice(0, MAX_BULK_APPROVALS);
  const heldBack = shown.length - approvable.length;
  const boxes = counted(batch.length, "box", "boxes");

  return (
    <div className="review-bulk">
      {batch.length > 0 && !confirming && (
        <button type="button" onClick={() => setConfirming(true)} disabled={busy}>
          {batch.length < approvable.length
            ? `Approve the first ${batch.length} shown`
            : `Approve ${batch.length} shown`}
        </button>
      )}
      {confirming && (
        <div role="alertdialog" aria-label={`Approve ${boxes}`}>
          <p>{`Approve ${boxes} without opening each one? Every box gets its own decision record.`}</p>
          <div className="review-bulk-actions">
            <button
              type="button"
              autoFocus
              onClick={() => setConfirming(false)}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="primary-action"
              onClick={() => onApprove(batch)}
              disabled={busy}
            >
              {`Approve ${boxes}`}
            </button>
          </div>
        </div>
      )}
      {heldBack > 0 && (
        <p>
          {heldBack === 1
            ? "1 flagged box or hard pair needs its own decision."
            : `${heldBack} flagged boxes or hard pairs need their own decision.`}
        </p>
      )}
    </div>
  );
}
