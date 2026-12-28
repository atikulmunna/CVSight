import { useEffect, useState } from "react";

import type { BoxGeometry } from "./editing";
import { loadSkuSuggestions } from "./skuSuggestionApi";

// Moving quickly from box to box, or nudging one, asks once at the end.
const SETTLE_MS = 150;
const RETRY_AFTER_MS = 60_000;

export type SuggestionTarget = BoxGeometry & { boxId: string; imageId: string };

export type SkuSuggestionState =
  | { status: "off" }
  | { status: "waiting" }
  | { status: "failed" }
  | { status: "ready"; skuIds: string[]; referencesWaiting: number };

// Both outlast a photo, so no later picker waits for a model that is not there. Without
// one, nothing asks again until the page is reloaded.
let modelIsOff = false;
let pausedUntil = 0;

// What to suggest for the box whose picker is open, or for none.
export function useSkuSuggestions(target: SuggestionTarget | null): SkuSuggestionState {
  const [isOff, setIsOff] = useState(modelIsOff);
  const [answer, setAnswer] = useState<{ boxId: string; state: SkuSuggestionState } | null>(null);
  const { boxId, imageId, x, y, width, height } = target ?? {};

  useEffect(() => {
    if (
      isOff ||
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
    // During a pause the answer is known, so the catalog shows at once.
    const delay = Date.now() < pausedUntil ? 0 : SETTLE_MS;
    const timer = window.setTimeout(() => {
      void ask(imageId, { x, y, width, height }, controller.signal).then((state) => {
        if (!controller.signal.aborted) {
          setIsOff(state.status === "off");
          setAnswer({ boxId, state });
        }
      });
    }, delay);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      // The suggestions were for the old shape, so they go before the new ones come.
      setAnswer(null);
    };
  }, [boxId, height, imageId, isOff, width, x, y]);

  if (!target || isOff) {
    return { status: "off" };
  }
  return answer?.boxId === target.boxId ? answer.state : { status: "waiting" };
}

async function ask(
  imageId: string,
  box: BoxGeometry,
  signal: AbortSignal,
): Promise<SkuSuggestionState> {
  if (Date.now() < pausedUntil) {
    return { status: "failed" };
  }
  try {
    const { state, skuIds, referencesWaiting } = await loadSkuSuggestions(imageId, box, signal);
    modelIsOff = state === "off";
    return modelIsOff ? { status: "off" } : { status: "ready", skuIds, referencesWaiting };
  } catch {
    if (!signal.aborted) {
      pausedUntil = Date.now() + RETRY_AFTER_MS;
    }
    return { status: "failed" };
  }
}
