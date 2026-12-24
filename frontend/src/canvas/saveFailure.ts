import { AnnotationSaveError } from "./annotationApi";
import type { SaveStatus } from "./useAnnotationAutosave";

export const PHOTO_STAYS_OPEN = "Changes could not be saved, so this photo stays open.";

const REFUSAL_REASONS: Record<string, string> = {
  invalid_sku: "This SKU cannot be used here. Pick another one.",
  invalid_geometry: "The box does not fit inside the photo.",
  invalid_polygon: "The outline is not valid.",
  invalid_state_transition: "The box has changed, so this step no longer applies.",
  annotation_not_found: "This box is no longer on the server.",
  image_not_found: "This photo is no longer on the server.",
};

// The server will not take this edit as it is, so sending it again cannot help. A stale
// revision is a conflict, and an ended session says nothing about the edit.
export function isRefusal(error: unknown): error is AnnotationSaveError {
  return (
    error instanceof AnnotationSaveError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 401 &&
    error.code !== "stale_revision"
  );
}

export function refusalReason(error: AnnotationSaveError): string {
  return REFUSAL_REASONS[error.code] ?? "The server refused this change.";
}

// How to show a failure that stops every save, not only one box.
export function saveFailure(error: unknown): { status: SaveStatus; message: string } {
  if (!(error instanceof AnnotationSaveError)) {
    return { status: "offline", message: "Offline. Local changes are safe" };
  }
  if (error.status === 401) {
    return {
      status: "signed out",
      message:
        "Your session has ended. Reload the page and sign in. Your changes are kept on this device.",
    };
  }
  return {
    status: "error",
    message: "The server could not save. Your changes are kept on this device.",
  };
}
