import { useEffect } from "react";

import { isEditableTarget } from "../canvas/canvasKeys";

export type ReviewCommand = "approve" | "flag" | "next" | "previous";

// The canvas uses none of these on their own, so a key never does two things at once.
const KEYS: Partial<Record<string, ReviewCommand>> = {
  y: "approve",
  x: "flag",
  arrowdown: "next",
  arrowup: "previous",
};

// While one of these is open, a key press is not meant for the open item.
const OPEN_QUESTION = '[aria-modal="true"], [role="alertdialog"]';

export function useReviewKeys(onCommand: (command: ReviewCommand) => void) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const command = reviewCommand(event);
      if (command) {
        event.preventDefault();
        onCommand(command);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onCommand]);
}

function reviewCommand(event: KeyboardEvent): ReviewCommand | null {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) {
    return null;
  }
  if (isEditableTarget(event.target) || document.querySelector(OPEN_QUESTION)) {
    return null;
  }
  const command = KEYS[event.key.toLowerCase()] ?? null;
  // A key held down must not decide one item after another.
  const decides = command === "approve" || command === "flag";
  return decides && event.repeat ? null : command;
}
