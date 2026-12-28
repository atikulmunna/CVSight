import { useEffect, useState } from "react";

import type { BoxGeometry } from "./editing";
import { loadSkuSuggestions, type SkuSuggestions } from "./skuSuggestionApi";

// Moving quickly from box to box, or nudging one, asks once at the end.
const SETTLE_MS = 150;
const RETRY_AFTER_MS = 60_000;

export type SuggestionTarget = BoxGeometry & { boxId: string; imageId: string };

export type SkuSuggestionState =
  | { status: "off" }
  | { status: "waiting" }
  | { status: "failed" }
  | { status: "ready"; skuIds: string[]; referencesWaiting: number };

// Without an image model no picker should wait for one, so this is remembered for every
// photo until the page is reloaded.
let modelIsOff = false;

// What to suggest for the box whose picker is open, or for none.
export function useSkuSuggestions(target: SuggestionTarget | null): SkuSuggestionState {
  const [unavailable, setUnavailable] = useState<"off" | "failed" | null>(
    modelIsOff ? "off" : null,
  );
  const [answer, setAnswer] = useState<{ boxId: string; found: SkuSuggestions } | null>(null);
  const { boxId, imageId, x, y, width, height } = target ?? {};

  // A service that is down is left alone for a while, so not every picker waits for it.
  useEffect(() => {
    if (unavailable !== "failed") {
      return;
    }
    const timer = window.setTimeout(() => setUnavailable(null), RETRY_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [unavailable]);

  useEffect(() => {
    if (
      unavailable ||
      boxId === undefined ||
      imageId === undefined ||
      x === undefined ||
      y === undefined ||
      width === undefined ||
      height === undefined
    ) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      loadSkuSuggestions(imageId, { x, y, width, height }, controller.signal)
        .then((found) => {
          if (controller.signal.aborted) {
            return;
          }
          if (found.state === "off") {
            modelIsOff = true;
            setUnavailable("off");
          } else {
            setAnswer({ boxId, found });
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setUnavailable("failed");
          }
        });
    }, SETTLE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [boxId, height, imageId, unavailable, width, x, y]);

  if (!target || unavailable === "off") {
    return { status: "off" };
  }
  if (unavailable === "failed") {
    return { status: "failed" };
  }
  return answer?.boxId === target.boxId
    ? { status: "ready", ...answer.found }
    : { status: "waiting" };
}
