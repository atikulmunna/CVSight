import type { BoxGeometry } from "./editing";

// The API gives the model five seconds. Longer than this, and the API is not answering.
const REQUEST_LIMIT_MS = 10_000;

export type SkuSuggestions = {
  // off: this installation has no image model.
  state: "off" | "ready";
  // Best first.
  skuIds: string[];
  // Reference photos that could not be compared yet.
  referencesWaiting: number;
};

// The SKUs whose reference photos look most like a box, given in the photo's own pixels.
// The box need not be saved.
export async function loadSkuSuggestions(
  imageId: string,
  { x, y, width, height }: BoxGeometry,
  signal: AbortSignal,
): Promise<SkuSuggestions> {
  const response = await fetch(`/api/images/${encodeURIComponent(imageId)}/sku-suggestions`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ x, y, width, height }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_LIMIT_MS)]),
  });
  if (!response.ok) {
    throw new Error("SKU suggestions are unavailable");
  }
  return parseSuggestions(await response.json());
}

function parseSuggestions(value: unknown): SkuSuggestions {
  const body = (value ?? {}) as Record<string, unknown>;
  const waiting = body.references_waiting;
  if (
    (body.state !== "off" && body.state !== "ready") ||
    !Array.isArray(body.suggestions) ||
    typeof waiting !== "number"
  ) {
    throw new Error("SKU suggestions could not be read");
  }
  return {
    state: body.state,
    skuIds: body.suggestions.map((item: { sku_id?: unknown } | null) => String(item?.sku_id)),
    referencesWaiting: waiting,
  };
}
