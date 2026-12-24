import { useEffect, useState } from "react";

import { counted } from "../counted";
import { VersionFact } from "./VersionFact";
import {
  loadReleaseReadiness,
  type ReadinessSplit,
  type ReleaseReadiness as Readiness,
} from "./versionsApi";

const SPLIT_LABELS: Record<ReadinessSplit["name"], string> = {
  train: "Train",
  valid: "Valid",
  test: "Test",
};

type ReportProps = {
  readiness: Readiness;
  // The number of the release before this version, null for a first version.
  previousNumber: number | null;
};

export function ReleaseReadiness({
  versionId,
  previousNumber,
}: {
  versionId: string;
  previousNumber: number | null;
}) {
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    loadReleaseReadiness(versionId)
      .then((loaded) => {
        if (active) {
          setReadiness(loaded);
        }
      })
      .catch(() => {
        if (active) {
          setFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [versionId, attempt]);

  function tryAgain() {
    setFailed(false);
    setAttempt((value) => value + 1);
  }

  return (
    <section className="release-readiness" aria-labelledby="release-readiness-title">
      <h4 id="release-readiness-title">Release readiness</h4>
      <p>
        What a release would hold if you signed it off now. Only finished photos and accepted
        boxes count.
      </p>
      {readiness && <ReadinessReport readiness={readiness} previousNumber={previousNumber} />}
      {!readiness && !failed && <p role="status">Counting photos and boxes...</p>}
      {failed && (
        <div className="release-readiness-failed" role="alert">
          <span>Release readiness could not be loaded.</span>
          <button type="button" onClick={tryAgain}>
            Try again
          </button>
        </div>
      )}
    </section>
  );
}

function ReadinessReport({ readiness, previousNumber }: ReportProps) {
  const { images, previous, skuCount } = readiness;
  return (
    <>
      <div className="working-version-facts">
        <VersionFact label="Finished photos" value={`${images.finished} of ${images.total}`} />
        <VersionFact label="Accepted boxes" value={String(readiness.boxes)} />
        {skuCount > 0 && (
          <VersionFact
            label={`SKUs under ${readiness.minSkuBoxes} boxes`}
            value={`${readiness.scarceSkuCount} of ${skuCount}`}
          />
        )}
        {readiness.productsWithoutSku > 0 && (
          <VersionFact
            label="Products without an active SKU"
            value={String(readiness.productsWithoutSku)}
          />
        )}
      </div>
      {previous && (
        <p>{`Since version ${previousNumber}: ${changesSince(previous, readiness.boxes)}.`}</p>
      )}
      {images.finished > 0 && <SplitCounts splits={readiness.splits} />}
      {skuCount > 0 && <SkuBoxes readiness={readiness} previousNumber={previousNumber} />}
    </>
  );
}

function changesSince(previous: NonNullable<Readiness["previous"]>, boxes: number): string {
  const { addedImages, removedImages } = previous;
  const changes: string[] = [];
  if (addedImages > 0) {
    changes.push(`${counted(addedImages, "photo")} added`);
  }
  if (removedImages > 0) {
    changes.push(`${removedImages} of its photos ${removedImages === 1 ? "is" : "are"} not finished`);
  }
  if (boxes !== previous.boxes) {
    changes.push(`boxes from ${previous.boxes} to ${boxes}`);
  }
  return changes.join(", ") || "no change in photos or box count";
}

function SplitCounts({ splits }: { splits: ReadinessSplit[] }) {
  const empty = splits.filter((split) => split.images === 0).map((split) => split.name);
  return (
    <>
      <h5>Photos per split at the default 70/20/10</h5>
      <div className="working-version-facts">
        {splits.map((split) => (
          <VersionFact
            key={split.name}
            label={SPLIT_LABELS[split.name]}
            value={`${counted(split.images, "photo")} · ${counted(split.boxes, "box", "boxes")}`}
          />
        ))}
      </div>
      {empty.length > 0 && (
        <p className="release-review-warning">
          Nothing would go to {empty.join(" and ")}. That happens with few photos, when an import
          already set the split, or when most photos come from one store, visit, or
          near-duplicate group.
        </p>
      )}
    </>
  );
}

function SkuBoxes({ readiness, previousNumber }: ReportProps) {
  const { minSkuBoxes, previous, skuCount, skus } = readiness;
  return (
    <details className="release-readiness-skus">
      <summary>Boxes per SKU</summary>
      {skus.length < skuCount && (
        <p>{`Showing the ${skus.length} SKUs with the fewest boxes, out of ${skuCount}.`}</p>
      )}
      <div role="region" aria-label="Boxes per SKU" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th scope="col">SKU</th>
              <th scope="col">Boxes</th>
              {previous && <th scope="col">Version {previousNumber}</th>}
            </tr>
          </thead>
          <tbody>
            {skus.map((sku) => (
              <tr key={sku.id}>
                <th scope="row">
                  {sku.name}
                  {sku.boxes < minSkuBoxes && (
                    <span className="version-status frozen">Few examples</span>
                  )}
                </th>
                <td>{sku.boxes}</td>
                {previous && <td>{sku.previousBoxes}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
