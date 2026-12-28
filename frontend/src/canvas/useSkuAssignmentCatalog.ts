import { useEffect, useMemo, useRef, useState } from "react";

import { loadCatalog } from "../catalog/api";
import { DEMO_SKUS } from "../catalog/demoCatalog";
import { searchSkus, type Sku } from "../catalog/model";
import { isUuid } from "./liveFixture";
import type { AnnotationBox, FixtureImage } from "./model";
import { useSkuSuggestions, type SuggestionTarget } from "./useSkuSuggestions";

const RECENTS_KEY = "shelfsight:sku-recents";
const MAX_RECENTS = 12;
// The number keys reach nine.
const MAX_CANDIDATES = 9;

type SkuAssignmentCatalogOptions = {
  enabled: boolean;
  // Whether the picker is open on the box.
  picking: boolean;
  box: AnnotationBox | null;
  images: FixtureImage[];
};

// fixture: the demo catalog, for the demo photo. failed: a real photo without its catalog.
export type CatalogSource = "loading" | "live" | "fixture" | "failed";

export function useSkuAssignmentCatalog({
  enabled,
  picking,
  box,
  images,
}: SkuAssignmentCatalogOptions) {
  const [skus, setSkus] = useState<Sku[]>(DEMO_SKUS);
  const [query, setQuery] = useState("");
  const [recents, setRecents] = useState(() => storedIds());
  const [source, setSource] = useState<"loading" | "live" | "fixture">(
    enabled ? "loading" : "fixture",
  );
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const controller = new AbortController();
    void loadCatalog((input, init) =>
      fetch(input, { ...init, signal: controller.signal }),
    )
      .then((loaded) => {
        setSkus(loaded);
        setSource("live");
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") {
          return;
        }
        setSkus(DEMO_SKUS);
        setSource("fixture");
      });
    return () => controller.abort();
  }, [enabled]);

  const isServerPhoto = isUuid(box?.imageId ?? "");
  // A demo SKU means nothing on a real photo, so until the catalog is here there is
  // nothing to pick.
  const hasCatalog = source === "live" || !isServerPhoto;
  const activeSkus = useMemo(
    () => (hasCatalog ? skus.filter((sku) => sku.status === "active") : []),
    [hasCatalog, skus],
  );
  const matches = useMemo(
    () => searchSkus(activeSkus.filter((sku) => !sku.isUnknown), query),
    [activeSkus, query],
  );
  const suggestions = useSkuSuggestions(
    picking && source === "live" ? suggestionTarget(box, images) : null,
  );
  // A search is the reviewer's own choice, so suggestions only fill the unsearched list.
  const suggestedIds =
    query === "" && suggestions.status === "ready" ? suggestions.skuIds : [];
  const suggested = suggestedIds
    .map((id) => matches.find((sku) => sku.id === id))
    .filter((sku) => sku !== undefined);
  // Nothing can be picked from a list that is about to move.
  const candidates =
    query === "" && suggestions.status === "waiting"
      ? []
      : [...suggested, ...matches.filter((sku) => !suggested.includes(sku))].slice(
          0,
          MAX_CANDIDATES,
        );
  const recentSkus = useMemo(() => {
    const byId = new Map(activeSkus.map((sku) => [sku.id, sku]));
    return recents
      .map((id) => byId.get(id))
      .filter((sku): sku is Sku => sku !== undefined && !sku.isUnknown);
  }, [activeSkus, recents]);

  function remember(sku: Sku) {
    if (sku.isUnknown) {
      return;
    }
    const next = [sku.id, ...recents.filter((id) => id !== sku.id)].slice(
      0,
      MAX_RECENTS,
    );
    setRecents(next);
    try {
      localStorage.setItem(RECENTS_KEY, JSON.stringify(next));
    } catch {
      return;
    }
  }

  return {
    candidates,
    // How many of the candidates, from the first, are suggestions.
    suggestedCount: suggested.length,
    suggestions,
    query,
    setQuery,
    recentSkus,
    unknownSku: activeSkus.find((sku) => sku.isUnknown) ?? null,
    source: source === "fixture" && isServerPhoto ? ("failed" as const) : source,
    searchInputRef,
    remember,
  };
}

// The box in its photo's own pixels, or null when there is none on a server photo.
function suggestionTarget(
  box: AnnotationBox | null,
  images: FixtureImage[],
): SuggestionTarget | null {
  const image = box && images[box.imageIndex];
  if (!image || !box.imageId || !isUuid(box.imageId)) {
    return null;
  }
  return {
    boxId: box.id,
    imageId: box.imageId,
    x: box.x - image.x,
    y: box.y - image.y,
    width: box.width,
    height: box.height,
  };
}

function storedIds(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RECENTS_KEY) ?? "[]");
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string").slice(0, MAX_RECENTS)
      : [];
  } catch {
    return [];
  }
}
