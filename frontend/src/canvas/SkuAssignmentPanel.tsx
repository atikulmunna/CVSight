import { Fragment, type RefObject } from "react";

import { hierarchyPath, type Sku } from "../catalog/model";
import type { AnnotationBox } from "./model";
import type { CatalogSource } from "./useSkuAssignmentCatalog";
import type { SkuSuggestionState } from "./useSkuSuggestions";

const SOURCE_LABELS: Record<CatalogSource, string> = {
  loading: "Loading",
  live: "Live catalog",
  fixture: "Local catalog",
  failed: "No catalog",
};

const EMPTY_LIST_TEXTS: Record<CatalogSource, string> = {
  loading: "Loading the catalog...",
  live: "No active SKU matches this search.",
  fixture: "No active SKU matches this search.",
  failed: "The catalog could not be loaded. Reload the page to try again.",
};

type SkuAssignmentPanelProps = {
  box: AnnotationBox;
  // How many selected product boxes an assignment names, when more than this one.
  targetCount?: number;
  candidates: Sku[];
  // How many of the candidates, from the first, are suggestions.
  suggestedCount: number;
  suggestions: SkuSuggestionState;
  query: string;
  recentSkus: Sku[];
  unknownSku: Sku | null;
  lastAssignedSku: Sku | null;
  source: CatalogSource;
  searchInputRef: RefObject<HTMLInputElement | null>;
  variant?: "panel" | "popover";
  onQueryChange: (query: string) => void;
  onAssign: (sku: Sku) => void;
  onClose?: () => void;
  onRemove?: () => void;
};

export function SkuAssignmentPanel({
  box,
  targetCount = 1,
  candidates,
  suggestedCount,
  suggestions,
  query,
  recentSkus,
  unknownSku,
  lastAssignedSku,
  source,
  searchInputRef,
  variant = "panel",
  onQueryChange,
  onAssign,
  onClose,
  onRemove,
}: SkuAssignmentPanelProps) {
  const note = suggestionNote(suggestions, query);
  return (
    <section
      className={`sku-assignment-panel${variant === "popover" ? " is-popover" : ""}`}
      aria-label="SKU assignment"
      onWheel={(event) => event.stopPropagation()}
    >
      <div className="assignment-heading">
        <div>
          <span className="eyebrow">
            {targetCount > 1 ? `Assign identity to ${targetCount} boxes` : "Assign identity"}
          </span>
          <strong>{box.skuId ? box.sku : "No SKU assigned"}</strong>
        </div>
        <span className="catalog-source">{SOURCE_LABELS[source]}</span>
        {onClose && (
          <button
            type="button"
            className="assignment-close"
            aria-label="Close SKU picker"
            onClick={onClose}
          >
            ×
          </button>
        )}
      </div>

      <label className="assignment-search">
        <span>Search SKUs <kbd>/</kbd></span>
        <input
          ref={searchInputRef}
          type="search"
          aria-label="SKU assignment search"
          placeholder="Name, UPC, brand, or variant"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
        />
      </label>

      {recentSkus.length > 0 && (
        <div className="assignment-recents">
          <span>Recent</span>
          <div>
            {recentSkus.slice(0, 4).map((sku) => (
              <button type="button" onClick={() => onAssign(sku)} key={sku.id}>
                {sku.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {note && (
        <p className="suggestion-note" role="status">
          {note}
        </p>
      )}

      <CandidateList
        candidates={candidates}
        suggestedCount={suggestedCount}
        assignedId={box.skuId}
        withPhotos={variant === "panel"}
        emptyText={note ? null : EMPTY_LIST_TEXTS[source]}
        onAssign={onAssign}
      />

      {variant === "panel" && <ReferenceImages sku={candidates[0] ?? null} />}

      <div className="assignment-fallbacks">
        <button
          type="button"
          onClick={() => lastAssignedSku && onAssign(lastAssignedSku)}
          disabled={!lastAssignedSku}
        >
          Same as previous <kbd>S</kbd>
        </button>
        <button
          type="button"
          className="unknown-action"
          onClick={() => unknownSku && onAssign(unknownSku)}
          disabled={!unknownSku}
        >
          Unknown / Other <kbd>U</kbd>
        </button>
        {onRemove && (
          <button type="button" className="reject-action" onClick={onRemove}>
            Delete box <kbd>Del</kbd>
          </button>
        )}
      </div>
    </section>
  );
}

function CandidateList({
  candidates,
  suggestedCount,
  assignedId,
  withPhotos,
  emptyText,
  onAssign,
}: {
  candidates: Sku[];
  suggestedCount: number;
  assignedId: string | null;
  withPhotos: boolean;
  emptyText: string | null;
  onAssign: (sku: Sku) => void;
}) {
  return (
    <div className="candidate-list" aria-label="SKU candidates">
      {candidates.map((sku, index) => (
        <Fragment key={sku.id}>
          {suggestedCount > 0 && index === 0 && (
            <span className="candidate-group">Suggested</span>
          )}
          {suggestedCount > 0 && index === suggestedCount && (
            <span className="candidate-group">Catalog</span>
          )}
          <button
            type="button"
            className={sku.id === assignedId ? "is-assigned" : ""}
            onClick={() => onAssign(sku)}
          >
            <span className="candidate-key">{index + 1}</span>
            {withPhotos &&
              (sku.referenceImages[0] ? (
                <img src={sku.referenceImages[0].thumbnailUrl} alt="" />
              ) : (
                <span className="reference-placeholder" aria-hidden="true">
                  {sku.name.charAt(0)}
                </span>
              ))}
            <span className="candidate-copy">
              <strong>{sku.name}</strong>
              <span>{hierarchyPath(sku) || sku.upc || "No catalog hierarchy"}</span>
            </span>
          </button>
        </Fragment>
      ))}
      {candidates.length === 0 && emptyText && (
        <p className="assignment-empty">{emptyText}</p>
      )}
    </div>
  );
}

// What the reviewer should know about the suggestions, or null when they speak for
// themselves. A search hides them.
function suggestionNote(suggestions: SkuSuggestionState, query: string): string | null {
  if (suggestions.status === "off" || query !== "") {
    return null;
  }
  if (suggestions.status === "waiting") {
    return "Looking for similar products...";
  }
  if (suggestions.status === "failed") {
    return "Suggestions are unavailable right now.";
  }
  const { referencesWaiting, skuIds } = suggestions;
  if (referencesWaiting > 0) {
    return referencesWaiting === 1
      ? "1 reference photo is not ready to be compared yet."
      : `${referencesWaiting} reference photos are not ready to be compared yet.`;
  }
  return skuIds.length === 0 ? "Add reference photos to SKUs to get suggestions." : null;
}

function ReferenceImages({ sku }: { sku: Sku | null }) {
  return (
    <div className="assignment-references">
      <span>Reference images</span>
      {sku && sku.referenceImages.length > 0 ? (
        <div>
          {sku.referenceImages.slice(0, 4).map((reference) => (
            <img
              src={reference.thumbnailUrl}
              alt={`${sku.name} reference`}
              key={reference.id}
            />
          ))}
        </div>
      ) : (
        <p>{sku ? "No references for this candidate" : "Choose a candidate"}</p>
      )}
    </div>
  );
}
