import type { AnnotationBox } from "./canvas/model";
import type { Workspace } from "./workspace";

const GUIDANCE: Record<Exclude<Workspace, "verify" | "assign">, string> = {
  propagate: "Human confirmation required",
  review: "Blocking risks must be cleared",
  analytics: "Verified snapshot metrics",
  catalog: "Catalog management",
};

// The top bar's note on how far the open photo is, or what the workspace expects.
export function WorkspaceProgress({
  workspace,
  reviewsGaps,
  annotations,
}: {
  workspace: Workspace;
  reviewsGaps: boolean;
  // Null while no photo is open, when there is no progress to show.
  annotations: AnnotationBox[] | null;
}) {
  if (workspace !== "verify" && workspace !== "assign" && !reviewsGaps) {
    return <span>{GUIDANCE[workspace]}</span>;
  }
  if (!annotations) {
    return null;
  }
  const active = annotations.filter((box) => box.lifecycleState !== "rejected");
  const accepted = active.filter(
    (box) => box.lifecycleState === "verified" && box.reviewState === "accepted",
  );
  if (reviewsGaps) {
    const gaps = accepted.filter((box) => box.classType === "gap");
    return <span>{`${gaps.length}/${active.length} gaps accepted`}</span>;
  }
  if (workspace === "assign") {
    const products = accepted.filter((box) => box.classType === "product");
    const assigned = products.filter((box) => box.skuId !== null);
    return <span>{`${assigned.length}/${products.length} assigned`}</span>;
  }
  const verified = active.filter((box) => box.state === "verified").length;
  const percent = active.length === 0 ? 0 : Math.round((verified / active.length) * 100);
  return (
    <>
      <span>{`${verified}/${active.length} verified`}</span>
      <span className="progress-track" aria-label={`${percent}% verified`}>
        <span style={{ width: `${percent}%` }} />
      </span>
    </>
  );
}
