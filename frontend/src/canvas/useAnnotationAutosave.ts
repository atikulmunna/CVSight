import { useCallback, useEffect, useRef, useState } from "react";

import { counted } from "../counted";
import {
  AnnotationSaveError,
  fetchAnnotation,
  saveAnnotation,
} from "./annotationApi";
import type { EditIntent } from "./editing";
import {
  EMPTY_HISTORY,
  mergeChange,
  recordAction,
  sameStep,
  takeRedo,
  takeUndo,
  transitionSteps,
  unsavedSteps,
  type BoxChange,
  type EditHistory,
  type EditStep,
} from "./history";
import {
  parseCanvasFixture,
  type AnnotationBox,
  type CanvasFixture,
} from "./model";
import { isRefusal, refusalReason, saveFailure } from "./saveFailure";

export type SaveStatus =
  | "saved"
  | "saving"
  | "offline"
  | "error"
  | "signed out"
  | "refused"
  | "conflict";
export type AutosaveMode = "quick" | "safe" | "manual";

type PendingEdit = {
  id: string;
  intent: EditIntent;
  box: AnnotationBox;
};

export type AnnotationConflict = {
  local: AnnotationBox;
  server: AnnotationBox;
};

// A box whose edit the server refused. It waits outside the queue, so other boxes keep
// saving, until the user corrects, retries or discards it.
export type RefusedEdit = {
  box: AnnotationBox;
  reason: string;
};

const DRAFT_PREFIX = "shelfsight:annotation-draft:";

const SAVE_DELAYS: Record<AutosaveMode, number | null> = {
  quick: 300,
  safe: 1_000,
  manual: null,
};

export function useAnnotationAutosave(fixture: CanvasFixture, username?: string) {
  const storageKey = workspaceStorageKey(fixture, username);
  const sharedKey = workspaceStorageKey(fixture);
  const [restored] = useState(() =>
    restoreWorkspace(fixture, localDraft(storageKey) ?? localDraft(sharedKey)),
  );
  const [annotations, setAnnotations] = useState(restored.annotations);
  const [mode, setMode] = useState<AutosaveMode>("safe");
  const [status, setStatus] = useState<SaveStatus>(
    restored.pending.length > 0 ? "saving" : "saved",
  );
  const [message, setMessage] = useState(
    restored.wasRestored ? "Recovered local work" : "All changes saved",
  );
  const [conflict, setConflict] = useState<AnnotationConflict | null>(null);
  const [refused, setRefused] = useState<RefusedEdit[]>([]);
  const [loadedBoxes] = useState(fixture.annotations);
  const [queueVersion, setQueueVersion] = useState(0);
  const [history, setHistory] = useState<EditHistory>(EMPTY_HISTORY);
  const annotationsRef = useRef(annotations);
  const pendingRef = useRef(restored.pending);
  const refusedRef = useRef<RefusedEdit[]>([]);
  // The server's copy of each box saved since the photo was loaded.
  const savedRef = useRef(new Map<string, AnnotationBox>());
  // The save in progress, or null while none is running.
  const savingRef = useRef<Promise<void> | null>(null);
  const historyRef = useRef<EditHistory>(EMPTY_HISTORY);
  // Collects the changes of the user action in progress, or null outside one.
  const actionRef = useRef<BoxChange[] | null>(null);

  const savedCopy = useCallback(
    ({ serverId }: AnnotationBox): AnnotationBox | null =>
      serverId === null
        ? null
        : (savedRef.current.get(serverId) ??
          loadedBoxes.find((box) => box.serverId === serverId) ??
          null),
    [loadedBoxes],
  );

  const unsavedEdits = useCallback(
    (box: AnnotationBox): PendingEdit[] =>
      unsavedSteps(savedCopy(box), box).map((step) => ({ id: box.id, ...step })),
    [savedCopy],
  );

  const store = useCallback(
    (nextAnnotations: AnnotationBox[], pending: PendingEdit[]) => {
      // Refused edits stay in the draft, so a reload tries them once more.
      const unsent = refusedRef.current.flatMap((item) => unsavedEdits(item.box));
      try {
        writeDraft(
          storageKey,
          JSON.stringify({
            version: 1,
            annotations: nextAnnotations.map(storedBox),
            pending: [...pending, ...unsent].map(({ id, intent, box }) =>
              intent === "create" ? { id, intent, box: storedBox(box) } : { id, intent },
            ),
          }),
        );
        if (sharedKey !== storageKey) {
          // This account's draft has taken over what was in it.
          localStorage.removeItem(sharedKey);
        }
        return true;
      } catch {
        setStatus("offline");
        setMessage("Local draft storage is unavailable");
        return false;
      }
    },
    [sharedKey, storageKey, unsavedEdits],
  );

  // Shows where the queue stands: still saving, stopped at refused changes, or done.
  const settle = useCallback(
    (savedMessage = "All changes saved") => {
      const refusedCount = refusedRef.current.length;
      if (pendingRef.current.length > 0) {
        setStatus("saving");
        setMessage(mode === "manual" ? "Unsaved changes" : "Saving changes");
      } else if (refusedCount > 0) {
        setStatus("refused");
        setMessage(
          `${counted(refusedCount, "change was", "changes were")} refused. ` +
            "Everything else is saved.",
        );
      } else {
        setStatus("saved");
        setMessage(savedMessage);
      }
    },
    [mode],
  );

  const showFailure = useCallback((error: unknown) => {
    const failure = saveFailure(error);
    setStatus(failure.status);
    setMessage(failure.message);
  }, []);

  const replaceRefused = useCallback((next: RefusedEdit[]) => {
    refusedRef.current = next;
    setRefused(next);
  }, []);

  // Replaces the waiting edits of a refused box with what it still needs, since a later
  // edit may have corrected it, such as a second SKU pick. If the refused edit is still
  // among them the box is set aside, so it is never sent over and over.
  const handleRefusal = useCallback(
    (sent: PendingEdit, reason: string) => {
      const box = annotationsRef.current.find((item) => item.id === sent.id) ?? sent.box;
      const others = pendingRef.current.filter((item) => item.id !== sent.id);
      const unsaved = unsavedEdits(box);
      if (unsaved.some((step) => sameStep(step, sent))) {
        pendingRef.current = others;
        replaceRefused([...refusedRef.current, { box, reason }]);
      } else {
        pendingRef.current = [...others, ...unsaved];
      }
    },
    [replaceRefused, unsavedEdits],
  );

  const dropRefused = useCallback(
    (id: string) => replaceRefused(refusedRef.current.filter((item) => item.box.id !== id)),
    [replaceRefused],
  );

  const replaceAnnotations = useCallback(
    (next: AnnotationBox[]) => {
      annotationsRef.current = next;
      setAnnotations(next);
      store(next, pendingRef.current);
    },
    [store],
  );

  const queueEdit = useCallback(
    (box: AnnotationBox, intent: EditIntent) => {
      const queue = pendingRef.current;
      const last = queue.at(-1);
      // While saving, the first queued edit is in flight and leaves the queue when its
      // response arrives, so a newer edit folded into it would be lost.
      const lastInFlight = savingRef.current !== null && queue.length === 1;
      const wasRefused = refusedRef.current.some((item) => item.box.id === box.id);
      // Undoing the deletion of a refused new box: the server never had it.
      const wasNeverSent =
        intent === "restore" &&
        box.serverId === null &&
        !queue.some((item) => item.id === box.id);
      if (wasRefused || wasNeverSent) {
        dropRefused(box.id);
        queue.push(...unsavedEdits(box));
      } else if (
        intent === "update" &&
        last?.id === box.id &&
        last.intent === "update" &&
        !lastInFlight
      ) {
        queue[queue.length - 1] = { id: box.id, intent, box };
      } else {
        queue.push({ id: box.id, intent, box });
      }
      store(annotationsRef.current, queue);
      if (!conflict) {
        settle();
      }
      setQueueVersion((value) => value + 1);
    },
    [conflict, dropRefused, settle, store, unsavedEdits],
  );

  const replaceHistory = useCallback((next: EditHistory) => {
    historyRef.current = next;
    setHistory(next);
  }, []);

  const record = useCallback(
    (change: BoxChange) => {
      if (actionRef.current) {
        actionRef.current = mergeChange(actionRef.current, change);
        return;
      }
      replaceHistory(recordAction(historyRef.current, [change]));
    },
    [replaceHistory],
  );

  // Groups the edits one user action makes, such as drawing a box and naming it, into
  // one undo step.
  const action = useCallback(
    (apply: () => void) => {
      if (actionRef.current) {
        apply();
        return;
      }
      actionRef.current = [];
      try {
        apply();
      } finally {
        const changes = actionRef.current ?? [];
        actionRef.current = null;
        replaceHistory(recordAction(historyRef.current, changes));
      }
    },
    [replaceHistory],
  );

  const edit = useCallback(
    (
      id: string,
      intent: EditIntent,
      update: (box: AnnotationBox) => AnnotationBox,
    ) => {
      const current = annotationsRef.current;
      const index = current.findIndex((box) => box.id === id);
      if (index < 0) {
        return;
      }
      const nextBox = update(current[index]!);
      if (nextBox === current[index]) {
        return;
      }
      const next = [...current];
      next[index] = nextBox;
      replaceAnnotations(next);
      queueEdit(nextBox, intent);
      record({ id, before: current[index]!, after: nextBox });
    },
    [queueEdit, record, replaceAnnotations],
  );

  const add = useCallback(
    (box: AnnotationBox) => {
      const next = [...annotationsRef.current, box];
      replaceAnnotations(next);
      queueEdit(box, "create");
      record({ id: box.id, before: null, after: box });
    },
    [queueEdit, record, replaceAnnotations],
  );

  // Moves each changed box to its state on one side of an action and returns the boxes
  // as they now stand. The moves are new edits, so they are not recorded again.
  const moveTo = useCallback(
    (changes: BoxChange[], target: (change: BoxChange) => AnnotationBox | null) => {
      const moved: AnnotationBox[] = [];
      for (const change of changes) {
        const current = annotationsRef.current.find((box) => box.id === change.id);
        if (!current) {
          continue;
        }
        const steps = transitionSteps(current, target(change));
        for (const step of steps) {
          replaceAnnotations(
            annotationsRef.current.map((item) => (item.id === step.box.id ? step.box : item)),
          );
          queueEdit(step.box, step.intent);
        }
        moved.push(steps.at(-1)?.box ?? current);
      }
      return moved;
    },
    [queueEdit, replaceAnnotations],
  );

  const undo = useCallback(() => {
    const taken = conflict ? null : takeUndo(historyRef.current);
    if (!taken) {
      return [];
    }
    replaceHistory(taken.history);
    return moveTo(taken.changes, (change) => change.before);
  }, [conflict, moveTo, replaceHistory]);

  const redo = useCallback(() => {
    const taken = conflict ? null : takeRedo(historyRef.current);
    if (!taken) {
      return [];
    }
    replaceHistory(taken.history);
    return moveTo(taken.changes, (change) => change.after);
  }, [conflict, moveTo, replaceHistory]);

  const remember = useCallback(
    (saved: AnnotationBox, sent: AnnotationBox) => {
      if (saved.serverId === null) {
        return;
      }
      // Responses carry no SKU name. When the server kept its own SKU, so does the name.
      const sku =
        saved.skuId === sent.skuId ? saved.sku : (savedCopy(saved)?.sku ?? "Unknown SKU");
      savedRef.current.set(saved.serverId, { ...saved, sku });
    },
    [savedCopy],
  );

  // A create that is repeated is answered with the box as it stands now, which may include
  // later changes. Edits still waiting here are either among those already, from another
  // tab, or were made without knowing about them, which is a conflict.
  const reconcileRepeatedCreate = useCallback(
    (sent: PendingEdit, saved: AnnotationBox) => {
      if (sent.intent !== "create" || (saved.revision ?? 1) === 1) {
        return;
      }
      const box = annotationsRef.current.find((item) => item.id === sent.id) ?? sent.box;
      const { serverId, revision } = saved;
      if (unsavedEdits({ ...box, serverId, revision }).length > 0) {
        throw new AnnotationSaveError(409, "stale_revision");
      }
      pendingRef.current = pendingRef.current.filter(
        (item) => item === sent || item.id !== sent.id,
      );
    },
    [unsavedEdits],
  );

  const saveQueue = useCallback(async () => {
    setStatus("saving");
    setMessage("Saving changes");
    try {
      while (pendingRef.current.length > 0) {
        const pending = pendingRef.current[0]!;
        let saved: AnnotationBox;
        try {
          saved = await saveAnnotation(pending.box, pending.intent, fetch, username);
        } catch (error) {
          if (!isRefusal(error)) {
            throw error;
          }
          handleRefusal(pending, refusalReason(error));
          continue;
        }
        remember(saved, pending.box);
        reconcileRepeatedCreate(pending, saved);
        pendingRef.current.shift();
        pendingRef.current = pendingRef.current.map((item) =>
          item.id === pending.id
            ? {
                ...item,
                box: {
                  ...item.box,
                  serverId: saved.serverId,
                  imageId: saved.imageId,
                  revision: saved.revision,
                },
              }
            : item,
        );
        const hasNewerEdit = pendingRef.current.some(
          (item) => item.id === pending.id,
        );
        const next = annotationsRef.current.map((box) => {
          if (box.id !== pending.id) {
            return box;
          }
          return hasNewerEdit
            ? {
                ...box,
                serverId: saved.serverId,
                imageId: saved.imageId,
                revision: saved.revision,
              }
            : saved;
        });
        annotationsRef.current = next;
        setAnnotations(next);
        store(next, pendingRef.current);
      }
      settle();
    } catch (error) {
      const pending = pendingRef.current[0];
      if (
        pending &&
        error instanceof AnnotationSaveError &&
        error.status === 409 &&
        error.code === "stale_revision"
      ) {
        // The server knows a box that was sent before, but whose answer was lost, by its id.
        const serverId = pending.box.serverId ?? pending.box.id;
        try {
          const server = await fetchAnnotation({ ...pending.box, serverId });
          const local =
            annotationsRef.current.find((box) => box.id === pending.id) ??
            pending.box;
          savedRef.current.set(serverId, server);
          setConflict({ local, server });
          setStatus("conflict");
          setMessage("Server and local changes conflict");
        } catch (fetchError) {
          showFailure(fetchError);
        }
        return;
      }
      showFailure(error);
    }
  }, [handleRefusal, reconcileRepeatedCreate, remember, settle, showFailure, store, username]);

  // Saves every waiting edit, or waits for the save already running. Resolves to whether
  // the server now has every edit.
  const flush = useCallback(async (): Promise<boolean> => {
    if (!savingRef.current && !conflict && pendingRef.current.length > 0) {
      savingRef.current = saveQueue().finally(() => {
        savingRef.current = null;
      });
    }
    await savingRef.current;
    return pendingRef.current.length === 0 && refusedRef.current.length === 0;
  }, [conflict, saveQueue]);

  const retryRefused = useCallback(
    (id: string) => {
      const item = refusedRef.current.find((candidate) => candidate.box.id === id);
      if (!item) {
        return;
      }
      dropRefused(id);
      pendingRef.current.push(...unsavedEdits(item.box));
      settle();
      void flush();
    },
    [dropRefused, flush, settle, unsavedEdits],
  );

  // Puts a refused box back to its last saved copy, or removes it if it never had one.
  const discardRefused = useCallback(
    (id: string) => {
      dropRefused(id);
      replaceAnnotations(
        annotationsRef.current.flatMap((box) => {
          if (box.id !== id) {
            return [box];
          }
          const saved = savedCopy(box);
          return saved ? [{ ...saved, id }] : [];
        }),
      );
      settle("Change discarded");
      setQueueVersion((value) => value + 1);
    },
    [dropRefused, replaceAnnotations, savedCopy, settle],
  );

  const useServerVersion = useCallback(() => {
    if (!conflict) {
      return;
    }
    pendingRef.current = pendingRef.current.filter(
      (item) => item.id !== conflict.local.id,
    );
    const next = annotationsRef.current.map((box) =>
      box.id === conflict.local.id ? conflict.server : box,
    );
    annotationsRef.current = next;
    setAnnotations(next);
    store(next, pendingRef.current);
    // The recorded states of this box no longer match the server, so undoing to one
    // could overwrite the version just chosen.
    replaceHistory(EMPTY_HISTORY);
    setConflict(null);
    settle("Using server version");
    setQueueVersion((value) => value + 1);
  }, [conflict, replaceHistory, settle, store]);

  const keepLocalVersion = useCallback(() => {
    if (!conflict) {
      return;
    }
    // The box may have changed again since the conflict showed, so take it as it stands.
    const { id } = conflict.local;
    const rebased = {
      ...(annotationsRef.current.find((box) => box.id === id) ?? conflict.local),
      serverId: conflict.server.serverId,
      imageId: conflict.server.imageId,
      revision: conflict.server.revision,
    };
    pendingRef.current = [
      ...unsavedEdits(rebased),
      ...pendingRef.current.filter((item) => item.id !== id),
    ];
    replaceAnnotations(
      annotationsRef.current.map((box) => (box.id === id ? rebased : box)),
    );
    setConflict(null);
    settle();
    setQueueVersion((value) => value + 1);
  }, [conflict, replaceAnnotations, settle, unsavedEdits]);

  useEffect(() => {
    const delay = SAVE_DELAYS[mode];
    if (delay === null || pendingRef.current.length === 0 || conflict) {
      return;
    }
    const timer = window.setTimeout(() => void flush(), delay);
    return () => window.clearTimeout(timer);
  }, [conflict, flush, mode, queueVersion]);

  useEffect(() => {
    const retry = () => {
      if (pendingRef.current.length > 0 && !conflict) {
        void flush();
      }
    };
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [conflict, flush]);

  // Asks before the page closes with unsaved edits. After an ended session a reload is
  // how to sign in again, so it goes ahead; the draft keeps the edits.
  const warnsOnClose = status !== "saved" && status !== "signed out";
  useEffect(() => {
    if (!warnsOnClose) {
      return;
    }
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [warnsOnClose]);

  return {
    annotations,
    edit,
    add,
    action,
    undo,
    redo,
    canUndo: history.undo.length > 0 && !conflict,
    canRedo: history.redo.length > 0 && !conflict,
    mode,
    setMode,
    status,
    message,
    conflict,
    refused,
    flush,
    retryRefused,
    discardRefused,
    useServerVersion,
    keepLocalVersion,
  };
}

// Each account has its own draft, because an edit is saved in the name of whoever is signed
// in. Drafts from before that were shared, and their key has no account.
function workspaceStorageKey(fixture: CanvasFixture, username?: string): string {
  const imageIds = fixture.images.map((image) => image.id).join(",");
  const account = username === undefined ? "" : `${username}:`;
  return `${DRAFT_PREFIX}${account}${imageIds}`;
}

function writeDraft(key: string, draft: string): void {
  try {
    localStorage.setItem(key, draft);
  } catch {
    // Drafts stay after their edits are saved, so a full storage has some to spare.
    removeSavedDrafts(key);
    localStorage.setItem(key, draft);
  }
}

function removeSavedDrafts(exceptKey: string): void {
  for (const key of Object.keys(localStorage)) {
    if (
      key !== exceptKey &&
      key.startsWith(DRAFT_PREFIX) &&
      localDraft(key)?.endsWith('"pending":[]}')
    ) {
      localStorage.removeItem(key);
    }
  }
}

function localDraft(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function restoreWorkspace(
  fixture: CanvasFixture,
  raw: string | null,
): {
  annotations: AnnotationBox[];
  pending: PendingEdit[];
  wasRestored: boolean;
} {
  try {
    if (!raw) {
      return { annotations: fixture.annotations, pending: [], wasRestored: false };
    }
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("invalid draft");
    }
    const stored = value as Record<string, unknown>;
    if (stored.version !== 1 || !Array.isArray(stored.annotations)) {
      throw new Error("invalid draft");
    }
    const parseBoxes = (boxes: unknown[]) =>
      parseCanvasFixture({
        name: fixture.name,
        image: { width: fixture.width, height: fixture.height },
        images: fixture.images,
        boxes,
      }).annotations;
    const draft = parseBoxes(stored.annotations);
    const pending = restorePending(stored.pending, draft, parseBoxes);
    const merged = mergeDraft(
      fixture.annotations,
      draft,
      new Set(pending.map((edit) => edit.id)),
    );
    return { annotations: merged.boxes, pending, wasRestored: merged.usedDraft };
  } catch {
    return { annotations: fixture.annotations, pending: [], wasRestored: false };
  }
}

function restorePending(
  stored: unknown,
  draft: AnnotationBox[],
  parseBoxes: (boxes: unknown[]) => AnnotationBox[],
): PendingEdit[] {
  const pending: PendingEdit[] = [];
  for (const item of Array.isArray(stored) ? stored : []) {
    const { id, intent, box: sent } = (item ?? {}) as Record<string, unknown>;
    const box = draft.find((candidate) => candidate.id === id);
    if (!box || !isEditIntent(intent)) {
      continue;
    }
    if (box.serverId !== null) {
      pending.push({ id: box.id, intent, box });
    } else if (!pending.some((edit) => edit.id === box.id)) {
      pending.push(
        ...newBoxSteps(sent ? parseBoxes([sent])[0]! : null, box).map((step) => ({
          id: box.id,
          ...step,
        })),
      );
    }
  }
  return pending;
}

// The server may have the box even if its answer never came, so the create goes out as it
// was first sent, and the later changes follow. Older drafts did not keep that first box.
function newBoxSteps(sent: AnnotationBox | null, box: AnnotationBox): EditStep[] {
  return sent
    ? [{ intent: "create", box: sent }, ...unsavedSteps(sent, box)]
    : unsavedSteps(null, box);
}

// The freshly loaded server copy wins unless the draft holds something the server does
// not have yet: an unsaved edit, a box that exists only locally, or a newer revision.
// Restoring the whole draft instead would hide server changes, such as SKU names.
function mergeDraft(
  serverBoxes: AnnotationBox[],
  draftBoxes: AnnotationBox[],
  pendingIds: Set<string>,
): { boxes: AnnotationBox[]; usedDraft: boolean } {
  const key = (box: AnnotationBox) => box.serverId ?? box.id;
  const draftByKey = new Map(draftBoxes.map((box) => [key(box), box]));
  let usedDraft = false;
  const boxes = serverBoxes.map((server) => {
    const draft = draftByKey.get(key(server));
    const keepDraft =
      draft !== undefined &&
      (pendingIds.has(draft.id) ||
        draft.serverId === null ||
        (draft.revision ?? 0) > (server.revision ?? 0));
    if (keepDraft) {
      usedDraft = true;
      return draft;
    }
    return server;
  });
  const serverKeys = new Set(serverBoxes.map(key));
  for (const draft of draftBoxes) {
    if (
      !serverKeys.has(key(draft)) &&
      (pendingIds.has(draft.id) || draft.serverId === null)
    ) {
      boxes.push(draft);
      usedDraft = true;
    }
  }
  return { boxes, usedDraft };
}

function storedBox(box: AnnotationBox): Record<string, unknown> {
  return {
    id: box.id,
    server_id: box.serverId,
    image_id: box.imageId,
    revision: box.revision,
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
    polygon: box.polygon,
    kind: box.classType,
    state: box.state,
    lifecycle_state: box.lifecycleState,
    review_state: box.reviewState,
    sku: box.sku,
    sku_id: box.skuId,
    confidence: box.confidence,
    occluded: box.occluded,
    truncated: box.truncated,
    shelf_row: box.shelfRow,
    image_index: box.imageIndex,
  };
}

function isEditIntent(value: unknown): value is EditIntent {
  return (
    value === "accept" ||
    value === "reject" ||
    value === "update" ||
    value === "create" ||
    value === "assign" ||
    value === "reopen" ||
    value === "restore"
  );
}
