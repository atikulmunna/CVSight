import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { AnnotationOverlay } from "./AnnotationOverlay";
import { AutosavePanel } from "./AutosavePanel";
import { BenchmarkPanel } from "./BenchmarkPanel";
import { BoxList } from "./BoxList";
import {
  acceptBox,
  assignSku,
  changeBoxClass,
  duplicateBox,
  flagBox,
  newBoxId,
  nudgeBox,
  pasteBox,
  rejectBox,
  resizeBox,
  type DrawnClass,
  type EditIntent,
} from "./editing";
import { CanvasTools, type CanvasTool } from "./CanvasTools";
import {
  canvasCommand,
  isEditableTarget,
  ZOOM_STEP,
  type CanvasCommand,
  type Direction,
} from "./canvasKeys";
import { copiedBoxes, copyBoxes } from "./clipboard";
import {
  hiddenBoxClasses,
  imageFilter,
  loadDisplaySettings,
  saveDisplaySettings,
  type DisplaySettings,
} from "./display";
import { DisplayPanel } from "./DisplayPanel";
import { PolygonDraftOverlay } from "./PolygonDraftOverlay";
import { RowStrip } from "./RowStrip";
import { GroupSelectionDetails, SelectionDetails } from "./SelectionDetails";
import { ShortcutHelp } from "./ShortcutHelp";
import { SkuAssignmentPanel } from "./SkuAssignmentPanel";
import { SmartFindPanel } from "./SmartFindPanel";
import { SmartPolygonPanel } from "./SmartPolygonPanel";
import type { AnnotationBox, AnnotationClass, CanvasFixture, ReviewOrder } from "./model";
import {
  boxPositions,
  confidenceOrder,
  isWaitingProposal,
  readingRows,
  spatialReadingOrder,
} from "./model";
import {
  addToSelection,
  rectBetween,
  selectMany,
  selectOnly,
  toggleSelected,
  type SceneRect,
  type Selection,
} from "./selection";
import {
  fitTransform,
  revealBox,
  zoomTransform,
  type SceneTransform,
} from "./transform";
import { useAnnotationAutosave, type SaveStatus } from "./useAnnotationAutosave";
import { useCanvasBenchmark } from "./useCanvasBenchmark";
import { useCanvasPointer } from "./useCanvasPointer";
import { usePolygonDrawing } from "./usePolygonDrawing";
import { prepareSmartTool } from "./smartBoxApi";
import { useSmartBox } from "./useSmartBox";
import { MAX_FIND_EXAMPLES, useSmartFind } from "./useSmartFind";
import { useSmartPolygon } from "./useSmartPolygon";
import { useSkuAssignmentCatalog } from "./useSkuAssignmentCatalog";
import type { Sku } from "../catalog/model";

type AnnotationWorkspaceProps = {
  fixture: CanvasFixture;
  mode?: "verify" | "assign";
  purpose?: "annotation" | "gap-review";
  // The saved annotation to open on. When it is not on the photo nothing is selected,
  // so a decision never lands on a different box.
  openOnAnnotationId?: string;
  // Gives the photo the room of the box list.
  hideBoxList?: boolean;
  // Takes no edits, because the photo is about to be judged as saved or replaced.
  locked?: boolean;
  // Whose unsaved edits these are.
  username?: string;
  // Adds the review queue's keys to the shortcut list.
  besideReviewQueue?: boolean;
  onAnnotationsChange?: (annotations: AnnotationBox[]) => void;
  onSaveStateChange?: (
    status: SaveStatus,
    // Resolves to whether the server has every edit.
    flush: () => Promise<boolean>,
  ) => void;
  // Shows the canvas performance check, a tool for measuring the canvas itself.
  measuring?: boolean;
};

const HANDLE_SCREEN_SIZE = 9;
// Proposals scored at least this much can be accepted together.
const CONFIDENT_PROPOSAL = 0.9;
const DEFAULT_VIEWPORT = { width: 900, height: 700 };

export function AnnotationWorkspace({
  fixture,
  mode = "verify",
  purpose = "annotation",
  openOnAnnotationId,
  hideBoxList,
  locked,
  username,
  besideReviewQueue,
  onAnnotationsChange,
  onSaveStateChange,
  measuring = false,
}: AnnotationWorkspaceProps) {
  const isGapReview = purpose === "gap-review";
  const outlinesProducts = fixture.projectType === "instance_segmentation";
  const autosave = useAnnotationAutosave(fixture, username);
  const [skuPickerOpen, setSkuPickerOpen] = useState(mode === "assign");
  const [lastAssignedSku, setLastAssignedSku] = useState<Sku | null>(null);
  const activeAnnotations = useMemo(
    () =>
      autosave.annotations.filter(
        (annotation) => annotation.lifecycleState !== "rejected",
      ),
    [autosave.annotations],
  );
  const workspaceAnnotations = useMemo(
    () =>
      mode === "assign"
        ? activeAnnotations.filter(
            (annotation) =>
              annotation.classType === "product" &&
              annotation.lifecycleState === "verified" &&
              annotation.reviewState === "accepted",
          )
        : activeAnnotations,
    [activeAnnotations, mode],
  );
  const [reviewOrder, setReviewOrder] = useState<ReviewOrder>("shelf");
  const orderedAnnotations = useMemo(
    () =>
      reviewOrder === "confidence"
        ? confidenceOrder(workspaceAnnotations)
        : spatialReadingOrder(workspaceAnnotations),
    [reviewOrder, workspaceAnnotations],
  );
  const shelfRows = useMemo(() => readingRows(workspaceAnnotations), [workspaceAnnotations]);
  const positions = useMemo(() => boxPositions(activeAnnotations), [activeAnnotations]);
  const confidentProposals = useMemo(
    () =>
      workspaceAnnotations.filter(
        (box) => isWaitingProposal(box) && (box.confidence ?? 0) >= CONFIDENT_PROPOSAL,
      ),
    [workspaceAnnotations],
  );
  const [selection, setSelection] = useState<Selection>(() => {
    if (openOnAnnotationId) {
      return selectOnly(
        orderedAnnotations.find((box) => box.serverId === openOnAnnotationId)?.id ?? null,
      );
    }
    return selectOnly(
      (isGapReview
        ? orderedAnnotations.find((box) => !isResolvedAnnotation(box))
        : orderedAnnotations[0]
      )?.id ?? orderedAnnotations[0]?.id ?? null,
    );
  });
  const selectedId = selection.primary;
  const setSelectedId = useCallback(
    (id: string | null) => setSelection(selectOnly(id)),
    [],
  );
  const [transform, setTransform] = useState<SceneTransform>({
    scale: 1,
    x: 0,
    y: 0,
  });
  const [viewportDimensions, setViewportDimensions] = useState(DEFAULT_VIEWPORT);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [tool, setTool] = useState<CanvasTool>("select");
  const drawMode: DrawnClass | null = tool === "product" || tool === "gap" ? tool : null;
  const availableTools: readonly CanvasTool[] =
    mode === "assign"
      ? ["select", "pan"]
      : isGapReview
        ? ["select", "pan", "gap"]
        : outlinesProducts
          ? ["select", "pan", "polygon", "smart", "gap"]
          : ["select", "pan", "product", "smart", "gap"];
  const [display, setDisplay] = useState<DisplaySettings>(loadDisplaySettings);
  const [hideAll, setHideAll] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const benchmark = useCanvasBenchmark({
    annotations: orderedAnnotations,
    selectedId,
    select: setSelectedId,
    viewportRef,
  });
  // SAM can answer, and a drag can end, after the canvas was locked or closed.
  const lockedRef = useRef(locked);
  useLayoutEffect(() => {
    lockedRef.current = locked;
    return () => {
      lockedRef.current = true;
    };
  }, [locked]);
  const {
    pendingPoint: smartBoxPoint,
    message: smartBoxMessage,
    request: requestSmartBoxAt,
  } = useSmartBox({ fixture, activeAnnotations, onBox: completeDrawnBox });
  const smartPolygon = useSmartPolygon({ fixture, activeAnnotations, onBox: completeDrawnBox });
  const smartPoint = smartBoxPoint ?? smartPolygon.pendingPoint;
  const smartMessage = outlinesProducts ? smartPolygon.message : smartBoxMessage;
  const polygonDrawing = usePolygonDrawing({ fixture, activeAnnotations, onBox: completeDrawnBox });
  const smartFind = useSmartFind({
    fixture,
    activeAnnotations,
    outlinesProducts,
    onFound: (boxes) => {
      if (lockedRef.current) {
        return false;
      }
      if (boxes.length > 0) {
        addBoxes(boxes);
        closeSkuPicker();
      }
      return true;
    },
  });
  const {
    panning,
    draftBox,
    draftEdit,
    marquee,
    crosshairRef,
    cancelDrawing,
    startGeometryDrag,
    handlers: pointerHandlers,
  } = useCanvasPointer({
    fixture,
    drawMode: mode === "verify" ? drawMode : null,
    clickTool: mode === "verify" && (tool === "smart" || tool === "polygon"),
    tool,
    spaceHeld,
    transform,
    setTransform,
    viewportRef,
    activeAnnotations,
    selectableAnnotations: orderedAnnotations,
    onBoxDrawn: completeDrawnBox,
    onToolClick: (point, imageIndex, shiftKey) => {
      if (tool === "polygon") {
        polygonDrawing.click(point, imageIndex, HANDLE_SCREEN_SIZE / transform.scale);
      } else if (imageIndex >= 0 && outlinesProducts) {
        void smartPolygon.click(point, imageIndex, !shiftKey);
      } else if (imageIndex >= 0) {
        void requestSmartBoxAt(point, imageIndex);
      }
    },
    onToolMove: polygonDrawing.move,
    onShapeChanged: (annotationId, { x, y, width, height, polygon }) => {
      if (lockedRef.current) {
        return;
      }
      autosave.edit(annotationId, "update", (box) => ({
        ...box,
        x,
        y,
        width,
        height,
        polygon,
        confidence: null,
      }));
    },
    onBoxClicked: (annotationId) => selectAnnotation(annotationId),
    onMarqueeSelect: selectInside,
    onBackgroundClick: () => {
      setSelectedId(null);
      setSkuPickerOpen(false);
    },
  });

  const displayedAnnotations = useMemo(() => {
    const boxes = draftEdit
      ? activeAnnotations.map((box) => (box.id === draftEdit.id ? draftEdit : box))
      : activeAnnotations;
    const drafts = [draftBox, smartPolygon.preview].filter(
      (box): box is AnnotationBox => box !== null,
    );
    return drafts.length > 0 ? [...boxes, ...drafts] : boxes;
  }, [activeAnnotations, draftBox, draftEdit, smartPolygon.preview]);
  const selectedBox =
    orderedAnnotations.find((annotation) => annotation.id === selectedId) ?? null;
  const selectedBoxes = useMemo(
    () => orderedAnnotations.filter((annotation) => selection.ids.has(annotation.id)),
    [orderedAnnotations, selection.ids],
  );
  const isGroup = selectedBoxes.length > 1;
  // Selected products are the examples for Find with SAM.
  const findExamples = selectedBoxes
    .filter((box) => box.classType === "product")
    .slice(0, MAX_FIND_EXAMPLES);
  const groupIds = useMemo(
    () => (isGroup ? new Set(selectedBoxes.map((box) => box.id)) : undefined),
    [isGroup, selectedBoxes],
  );
  const showSkuPicker =
    skuPickerOpen &&
    selectedBox?.classType === "product" &&
    selectedBox.lifecycleState !== "rejected";
  const assignmentCatalog = useSkuAssignmentCatalog({
    enabled: mode === "assign" || skuPickerOpen,
    picking: showSkuPicker,
    box: selectedBox,
    images: fixture.images,
  });

  useEffect(() => {
    onAnnotationsChange?.(autosave.annotations);
  }, [autosave.annotations, onAnnotationsChange]);

  // Picking the smart tool sends the photo to SAM ahead of the first click.
  useEffect(() => {
    if (mode === "verify" && tool === "smart") {
      fixture.images.forEach((image) => prepareSmartTool(image.id));
    }
  }, [fixture.images, mode, tool]);

  // Before the photo shows, so no action can count edits as saved without asking first.
  useLayoutEffect(() => {
    onSaveStateChange?.(autosave.status, autosave.flush);
  }, [autosave.flush, autosave.status, onSaveStateChange]);

  const fitView = useCallback(() => {
    const viewport = viewportSize(viewportRef.current);
    setTransform(
      fitTransform(viewport, { width: fixture.width, height: fixture.height }),
    );
  }, [fixture.height, fixture.width]);

  useEffect(() => {
    fitView();
    const handleResize = () => {
      fitView();
      setViewportDimensions(viewportSize(viewportRef.current));
    };
    handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
    // The box list takes its room from the canvas.
  }, [fitView, hideBoxList]);

  // The whole photo shows when it opens, and panning to its first box would push it off
  // center. Boxes picked later, or asked for, are moved clear of the edges and the tools.
  const openedOnRef = useRef(openOnAnnotationId || isGapReview ? null : selectedBox);
  useEffect(() => {
    if (!selectedBox || selectedBox === openedOnRef.current) {
      return;
    }
    openedOnRef.current = null;
    setTransform((current) =>
      revealBox(current, viewportSize(viewportRef.current), selectedBox),
    );
  }, [selectedBox]);

  const selectRelative = useCallback(
    (delta: number) => {
      if (orderedAnnotations.length === 0) {
        return;
      }
      const currentIndex = orderedAnnotations.findIndex((box) => box.id === selectedId);
      const nextIndex =
        currentIndex < 0
          ? 0
          : (currentIndex + delta + orderedAnnotations.length) %
            orderedAnnotations.length;
      setSelectedId(orderedAnnotations[nextIndex]!.id);
    },
    [orderedAnnotations, selectedId, setSelectedId],
  );

  function selectAnnotation(annotationId: string, extend = false) {
    if (extend) {
      setSelection((current) => toggleSelected(current, annotationId));
      if (mode === "verify") {
        setSkuPickerOpen(false);
      }
      return;
    }
    setSelectedId(annotationId);
    const annotation = activeAnnotations.find((box) => box.id === annotationId);
    setSkuPickerOpen(annotation?.classType === "product");
  }

  // In Assign SKUs the number keys pick from the list, so the search waits for its key.
  useEffect(() => {
    if (mode === "verify" && showSkuPicker) {
      assignmentCatalog.searchInputRef.current?.focus();
    }
  }, [assignmentCatalog.searchInputRef, mode, showSkuPicker]);

  // Both workspaces open on their first box, so shortcuts work before any click.
  useEffect(() => {
    viewportRef.current?.focus({ preventScroll: true });
  }, [mode]);

  // Locking takes the focus out of the canvas, and the shortcuts with it.
  useEffect(() => {
    if (!locked && document.activeElement === document.body) {
      viewportRef.current?.focus({ preventScroll: true });
    }
  }, [locked]);

  function zoomBy(multiplier: number) {
    const viewport = viewportSize(viewportRef.current);
    setTransform((current) =>
      zoomTransform(current, current.scale * multiplier, {
        x: viewport.width / 2,
        y: viewport.height / 2,
      }),
    );
  }

  function stepHistory(direction: "undo" | "redo") {
    const moved = direction === "undo" ? autosave.undo() : autosave.redo();
    if (moved.length === 0) {
      return;
    }
    // Selecting the changed boxes pans to them, so the reviewer sees what was undone.
    setSelection(
      selectMany(
        moved.filter((box) => box.lifecycleState !== "rejected").map((box) => box.id),
      ),
    );
    if (mode === "verify") {
      closeSkuPicker();
    }
  }

  // One action over every selected box, so a group decision undoes in one step.
  function editSelection(
    intent: EditIntent,
    update: (box: AnnotationBox) => AnnotationBox,
  ) {
    editBoxes(selectedBoxes, intent, update);
  }

  // One action over several boxes, so a group decision undoes in one step.
  function editBoxes(
    boxes: readonly AnnotationBox[],
    intent: EditIntent,
    update: (box: AnnotationBox) => AnnotationBox,
  ) {
    autosave.action(() => {
      for (const box of boxes) {
        autosave.edit(box.id, intent, update);
      }
    });
  }

  function addBoxes(boxes: AnnotationBox[]) {
    autosave.action(() => {
      for (const box of boxes) {
        autosave.add(box);
      }
    });
    setSelection(selectMany(boxes.map((box) => box.id)));
  }

  function acceptSelected() {
    if (isGroup) {
      editSelection("accept", acceptBox);
      return;
    }
    if (!selectedId || !selectedBox || isResolvedAnnotation(selectedBox)) {
      return;
    }
    autosave.edit(selectedId, "accept", acceptBox);
    moveToNextDecision(selectedId);
  }

  // Every decision moves on to the next undecided box, so a reviewer can work through a
  // shelf with repeated A presses or Accept clicks instead of selecting each box.
  function moveToNextDecision(fromId: string) {
    setSelectedId(nextUnresolvedId(orderedAnnotations, fromId));
    closeSkuPicker();
  }

  function flagSelected() {
    editSelection("update", flagBox);
  }

  function rejectSelected() {
    if (isGroup) {
      editSelection("reject", rejectBox);
      setSelectedId(null);
      closeSkuPicker();
      return;
    }
    if (!selectedId) {
      return;
    }
    autosave.edit(selectedId, "reject", rejectBox);
    if (drawMode) {
      // While drawing, removing a box leaves nothing selected instead of panning away.
      setSelectedId(null);
      closeSkuPicker();
    } else {
      moveToNextDecision(selectedId);
    }
  }

  function duplicateSelected() {
    if (selectedBoxes.length === 0) {
      return;
    }
    addBoxes(
      selectedBoxes.map((box) => duplicateBox(box, newBoxId(), fixture)),
    );
  }

  // A copy outlives this workspace, so it can be pasted into the next photo.
  function copySelection() {
    copyBoxes({ boxes: selectedBoxes, images: fixture.images });
  }

  function pasteCopies() {
    const copied = copiedBoxes();
    if (!copied) {
      return;
    }
    const pasted = copied.boxes
      .filter((box) => !isGapReview || box.classType === "gap")
      .map((box) =>
        pasteBox(box, newBoxId(), copied.images[box.imageIndex], fixture.images),
      );
    if (pasted.length === 0) {
      return;
    }
    addBoxes(pasted);
    closeSkuPicker();
  }

  function selectAll() {
    setSelection(selectMany(orderedAnnotations.map((box) => box.id)));
    if (mode === "verify") {
      closeSkuPicker();
    }
  }

  function changeDisplay(next: DisplaySettings) {
    setDisplay(next);
    saveDisplaySettings(next);
  }

  function closeHelp() {
    setHelpOpen(false);
    viewportRef.current?.focus();
  }

  function completeDrawnBox(completed: AnnotationBox) {
    if (lockedRef.current) {
      return;
    }
    setSelectedId(completed.id);
    if (completed.classType === "product" && lastAssignedSku) {
      // Shelves repeat products, so a new box takes the previous SKU through the same
      // accept and assign steps as the picker; / changes it.
      const sku = lastAssignedSku;
      autosave.action(() => {
        autosave.add(completed);
        autosave.edit(completed.id, "accept", acceptBox);
        autosave.edit(completed.id, "assign", (box) => assignSku(box, sku.id, sku.name));
      });
      closeSkuPicker();
    } else {
      autosave.add(completed);
      // A drawn product needs its SKU next, so the picker opens on it straight away.
      setSkuPickerOpen(completed.classType === "product");
    }
  }

  function selectInside(ids: string[], extend: boolean) {
    setSelection((current) => (extend ? addToSelection(current, ids) : selectMany(ids)));
    if (mode === "verify") {
      setSkuPickerOpen(false);
    }
  }

  function changeSelectedShelfRow(shelfRow: number | null) {
    if (!selectedId) {
      return;
    }
    autosave.edit(selectedId, "update", (box) => ({ ...box, shelfRow }));
  }

  function changeSelectedClass(classType: AnnotationClass) {
    editSelection("update", (box) => changeBoxClass(box, classType));
    setSkuPickerOpen(!isGroup && classType === "product");
  }

  // Naming accepts each box first, because only accepted products may carry a SKU.
  function assignSelectedSku(sku: Sku) {
    const targets = selectedBoxes.filter((box) => box.classType === "product");
    if (!selectedId || targets.length === 0) {
      return;
    }
    const currentIndex = orderedAnnotations.findIndex(
      (annotation) => annotation.id === selectedId,
    );
    autosave.action(() => {
      for (const target of targets) {
        autosave.edit(target.id, "accept", acceptBox);
        autosave.edit(target.id, "assign", (box) => assignSku(box, sku.id, sku.name));
      }
    });
    assignmentCatalog.remember(sku);
    // The search was for this box. The next one starts with the whole list.
    assignmentCatalog.setQuery("");
    setLastAssignedSku(sku);
    if (targets.length > 1) {
      // A group stays selected, so the reviewer sees every box it named.
      if (mode === "verify") {
        closeSkuPicker();
      }
    } else if (mode === "assign") {
      viewportRef.current?.focus();
      const next = orderedAnnotations[currentIndex + 1];
      if (next) {
        setSelectedId(next.id);
      }
    } else if (drawMode === "product") {
      // Stay on the box just named instead of jumping (and panning) elsewhere.
      closeSkuPicker();
    } else {
      moveToNextDecision(selectedId);
    }
  }

  // The verify picker is a popover over the shelf, so it closes once used and hands the
  // keyboard back to the canvas shortcuts.
  function closeSkuPicker() {
    setSkuPickerOpen(false);
    viewportRef.current?.focus();
  }

  // Pressing a drawing tool's key again returns to Select, as the old toggle did.
  function chooseTool(next: CanvasTool) {
    if (!availableTools.includes(next)) {
      return;
    }
    setTool((current) => (current === next && next !== "select" ? "select" : next));
    cancelDrawing();
    // Leaving an outline tool keeps the outline the reviewer built.
    smartPolygon.finish();
    polygonDrawing.finish();
  }

  function editGeometry(
    direction: Direction,
    resize: boolean,
  ) {
    if (!selectedId || isGroup) {
      return;
    }
    const deltaX = direction === "left" ? -1 : direction === "right" ? 1 : 0;
    const deltaY = direction === "up" ? -1 : direction === "down" ? 1 : 0;
    autosave.edit(selectedId, "update", (box) =>
      resize
        ? resizeBox(box, deltaX, deltaY, fixture)
        : nudgeBox(box, deltaX, deltaY, fixture),
    );
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (isEditableTarget(event.target)) {
      return;
    }
    if (event.code === "Space") {
      event.preventDefault();
      setSpaceHeld(true);
      return;
    }
    const command = canvasCommand(event, {
      mode,
      candidateCount: assignmentCatalog.candidates.length,
      hasUnknownSku: assignmentCatalog.unknownSku !== null,
      hasPreviousSku: lastAssignedSku !== null,
      selectedIsProduct: selectedBox?.classType === "product",
      hasSelection: selectedBoxes.length > 0,
      hasCopy: copiedBoxes() !== null,
      hasOutlineDraft: smartPolygon.draft !== null || polygonDrawing.draft !== null,
      drawingPolygon: polygonDrawing.draft !== null,
    });
    if (command) {
      event.preventDefault();
      // A key held down would name box after box.
      if (!event.repeat || !command.type.startsWith("assign")) {
        runCommand(command);
      }
    }
  }

  // canvasCommand asks for an assignment only when its SKU exists, so the lookups below
  // always find one.
  function runCommand(command: CanvasCommand) {
    switch (command.type) {
      case "undo":
      case "redo":
        return stepHistory(command.type);
      case "selectAll":
        return selectAll();
      case "copy":
        return copySelection();
      case "paste":
        return pasteCopies();
      case "assignCandidate":
        return assignSelectedSku(assignmentCatalog.candidates[command.index]!);
      case "assignUnknown":
        return assignSelectedSku(assignmentCatalog.unknownSku!);
      case "assignPrevious":
        return assignSelectedSku(lastAssignedSku!);
      case "searchCatalog":
        return assignmentCatalog.searchInputRef.current?.focus();
      case "editGeometry":
        return editGeometry(command.direction, command.resize);
      case "accept":
        return acceptSelected();
      case "reject":
        return rejectSelected();
      case "changeSku":
        setSkuPickerOpen(true);
        return assignmentCatalog.searchInputRef.current?.focus();
      case "flag":
        return flagSelected();
      case "duplicate":
        return duplicateSelected();
      case "showShortcuts":
        return setHelpOpen(true);
      case "toggleBoxes":
        return setHideAll((current) => !current);
      case "chooseTool":
        return chooseTool(command.tool);
      case "step":
        return selectRelative(command.delta);
      case "finishOutline":
        smartPolygon.finish();
        return polygonDrawing.finish();
      case "removeLastPoint":
        return polygonDrawing.removeLastPoint();
      case "clear":
        if (smartPolygon.draft) {
          return smartPolygon.cancel();
        }
        if (polygonDrawing.draft) {
          return polygonDrawing.cancel();
        }
        setTool("select");
        cancelDrawing();
        setSelectedId(null);
        return setSkuPickerOpen(false);
      case "zoom":
        return zoomBy(command.factor);
    }
  }

  return (
    <main className="annotation-workspace" inert={locked}>
      {!hideBoxList && (
        <BoxList
          title={isGapReview ? "Visible gaps" : mode === "assign" ? "Verified products" : "Facings"}
          boxes={orderedAnnotations}
          positions={positions}
          totalCount={activeAnnotations.length}
          selectedIds={selection.ids}
          focusedId={selectedBox?.id ?? null}
          onSelect={selectAnnotation}
          order={reviewOrder}
          onOrderChange={mode === "verify" ? setReviewOrder : undefined}
          acceptConfident={
            mode === "verify"
              ? {
                  count: confidentProposals.length,
                  threshold: CONFIDENT_PROPOSAL,
                  onAccept: () => editBoxes(confidentProposals, "accept", acceptBox),
                }
              : undefined
          }
        />
      )}

      <section className={`canvas-column${isGapReview ? "" : " has-row-strip"}`}>
        <CanvasNotes
          message={smartMessage}
          boxesHidden={hideAll || display.hiddenClasses.length > 0}
        />
        <div
          className={`canvas-viewport tool-${tool}${panning ? " is-panning" : ""}${
            spaceHeld || tool === "pan" ? " is-pan-ready" : ""
          }${drawMode ? ` is-drawing is-drawing-${drawMode}` : ""}${
            smartPoint ? " is-smart-pending" : ""
          }`}
          ref={viewportRef}
          tabIndex={0}
          aria-label="Shelf annotation canvas"
          onKeyDown={handleKeyDown}
          onKeyUp={(event) => {
            if (event.code === "Space") {
              setSpaceHeld(false);
            }
          }}
          onBlur={() => setSpaceHeld(false)}
          {...pointerHandlers}
        >
          <div
            className={`canvas-scene${hiddenBoxClasses(display, hideAll)}`}
            style={
              {
                width: fixture.width,
                height: fixture.height,
                transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
                "--ov-fill-op": display.boxFill / 100,
              } as React.CSSProperties
            }
          >
            <div
              className="image-layer"
              aria-label="Shelf image"
              style={{ filter: imageFilter(display) }}
            >
              {fixture.images.map((image) => (
                <img
                  src={image.url}
                  alt=""
                  draggable={false}
                  style={{
                    left: image.x,
                    top: image.y,
                    width: image.width,
                    height: image.height,
                  }}
                  key={image.id}
                />
              ))}
            </div>
            <AnnotationOverlay
              annotations={displayedAnnotations}
              positions={positions}
              width={fixture.width}
              height={fixture.height}
              selectedId={isGroup ? null : selectedId}
              groupIds={groupIds}
              interactive={!spaceHeld && tool === "select"}
              handleSize={HANDLE_SCREEN_SIZE / transform.scale}
              handlesActive={!spaceHeld && tool !== "pan"}
              onSelect={selectAnnotation}
              onGeometryStart={startGeometryDrag}
            />
            {polygonDrawing.draft && (
              <PolygonDraftOverlay
                draft={polygonDrawing.draft}
                width={fixture.width}
                height={fixture.height}
                pointSize={HANDLE_SCREEN_SIZE / transform.scale}
              />
            )}
          </div>
          {smartPolygon.draft?.clicks.map((click, index) => (
            <div
              className={`smart-click${click.include ? " is-included" : " is-excluded"}`}
              aria-hidden="true"
              style={{
                left: transform.x + click.x * transform.scale,
                top: transform.y + click.y * transform.scale,
              }}
              key={index}
            />
          ))}
          {smartPoint && (
            <div
              className="smart-box-pending"
              aria-hidden="true"
              style={{
                left: transform.x + smartPoint.x * transform.scale,
                top: transform.y + smartPoint.y * transform.scale,
              }}
            />
          )}
          {smartPolygon.draft && (
            <SmartPolygonPanel
              pointCount={smartPolygon.draft.pointCount}
              maxPointCount={smartPolygon.draft.outline.points.length}
              onPointCountChange={smartPolygon.setPointCount}
              onFinish={() => {
                smartPolygon.finish();
                viewportRef.current?.focus();
              }}
              onCancel={() => {
                smartPolygon.cancel();
                viewportRef.current?.focus();
              }}
            />
          )}
          {(drawMode || tool === "smart" || tool === "polygon") && (
            <div className="draw-crosshair" ref={crosshairRef} aria-hidden="true" />
          )}
          {marquee?.moved && (
            <div
              className="selection-marquee"
              aria-hidden="true"
              style={screenRect(
                rectBetween(marquee.start, marquee.end),
                transform,
              )}
            />
          )}
          {showSkuPicker && selectedBox && (
            <div
              className="sku-picker-popover"
              style={skuPickerPosition(
                selectedBox,
                transform,
                viewportDimensions,
              )}
            >
              <SkuAssignmentPanel
                box={selectedBox}
                targetCount={selectedBoxes.filter((box) => box.classType === "product").length}
                candidates={assignmentCatalog.candidates}
                suggestedCount={assignmentCatalog.suggestedCount}
                suggestions={assignmentCatalog.suggestions}
                query={assignmentCatalog.query}
                recentSkus={assignmentCatalog.recentSkus}
                unknownSku={assignmentCatalog.unknownSku}
                lastAssignedSku={lastAssignedSku}
                source={assignmentCatalog.source}
                searchInputRef={assignmentCatalog.searchInputRef}
                onQueryChange={assignmentCatalog.setQuery}
                onAssign={assignSelectedSku}
                onClose={() => {
                  setSelectedId(null);
                  closeSkuPicker();
                }}
                onRemove={mode === "verify" && !isGroup ? rejectSelected : undefined}
              />
            </div>
          )}
          <div className="zoom-controls" aria-label="Canvas zoom controls">
            <button type="button" aria-label="Zoom in" onClick={() => zoomBy(ZOOM_STEP)}>
              +
            </button>
            <output aria-label="Zoom level">{Math.round(transform.scale * 100)}%</output>
            <button type="button" aria-label="Zoom out" onClick={() => zoomBy(1 / ZOOM_STEP)}>
              −
            </button>
            <button type="button" onClick={fitView}>
              Fit
            </button>
          </div>
          <CanvasTools
            tool={tool}
            available={availableTools}
            smartLabel={outlinesProducts ? "Smart polygon" : "Smart box"}
            onChange={chooseTool}
            history={{
              canUndo: autosave.canUndo,
              canRedo: autosave.canRedo,
              onUndo: () => stepHistory("undo"),
              onRedo: () => stepHistory("redo"),
            }}
          />
          <div className="shortcut-strip">
            <span>
              {mode === "assign"
                ? "1-9 assign · S same as previous · U unknown"
                : `A accept · R reject · F flag${
                    isGapReview
                      ? ""
                      : outlinesProducts
                        ? " · P outline · M smart polygon"
                        : " · B box · M smart box"
                  } · G gap`}
            </span>
            <span>Ctrl+Z undo</span>
            <button type="button" onClick={() => setHelpOpen(true)}>
              <kbd>?</kbd> All shortcuts
            </button>
          </div>
        </div>
        {!isGapReview && (
          <RowStrip
            row={
              (selectedBox && shelfRows.find((row) => row.includes(selectedBox))) || null
            }
            images={fixture.images}
            selectedIds={selection.ids}
            onSelect={(id) => selectAnnotation(id)}
          />
        )}
      </section>

      <aside className="detail-panel" aria-label="Selection details">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">
              {isGroup ? "Selection" : isGapReview ? "Selected gap" : "Selected facing"}
            </span>
            {isGroup ? (
              <strong>{selectedBoxes.length} boxes</strong>
            ) : (
              <strong title={selectedBox?.id}>
                {selectedBox ? positions.get(selectedBox.id) : "None"}
              </strong>
            )}
          </div>
          <span className="panel-count">
            {isGroup
              ? selectedBoxes.length
              : selectedBox
                ? orderedAnnotations.indexOf(selectedBox) + 1
                : 0}{" "}
            / {orderedAnnotations.length}
          </span>
        </div>
        {isGroup ? (
          <GroupSelectionDetails
            boxes={selectedBoxes}
            onAccept={acceptSelected}
            onReject={rejectSelected}
            onFlag={flagSelected}
            onDuplicate={duplicateSelected}
            onClassChange={changeSelectedClass}
            showVerificationActions={mode === "verify"}
            lockGapClass={isGapReview}
          />
        ) : selectedBox ? (
          <SelectionDetails
            fixture={fixture}
            box={selectedBox}
            onAccept={acceptSelected}
            onReject={rejectSelected}
            onFlag={flagSelected}
            onDuplicate={duplicateSelected}
            onShelfRowChange={changeSelectedShelfRow}
            onClassChange={changeSelectedClass}
            showVerificationActions={mode === "verify"}
            lockGapClass={isGapReview}
          />
        ) : (
          <p className="empty-state">
            {isGapReview
              ? "No gap selected. Empty shelf-space boxes are the review target."
              : "Choose a box on the canvas or in the list."}
          </p>
        )}
        {mode === "verify" && !isGapReview && (
          <SmartFindPanel
            exampleCount={findExamples.length}
            pending={smartFind.pending}
            message={smartFind.message}
            onFind={(text) => void smartFind.find(text, findExamples)}
          />
        )}
        <AutosavePanel
          mode={autosave.mode}
          onModeChange={autosave.setMode}
          status={autosave.status}
          message={autosave.message}
          onSave={() => void autosave.flush()}
          conflict={autosave.conflict}
          onUseServer={autosave.useServerVersion}
          onKeepLocal={autosave.keepLocalVersion}
          refused={autosave.refused}
          onShowBox={selectAnnotation}
          onDiscard={autosave.discardRefused}
          onRetry={autosave.retryRefused}
        />
        <DisplayPanel
          settings={display}
          hideAll={hideAll}
          onChange={changeDisplay}
          onHideAllChange={setHideAll}
        />
        {mode === "verify" && measuring && (
          <BenchmarkPanel
            benchmark={benchmark.benchmark}
            error={benchmark.error}
            running={benchmark.running}
            onRun={() => void benchmark.run()}
          />
        )}
      </aside>
      {helpOpen && (
        <ShortcutHelp
          context={{ mode, isGapReview, outlinesProducts, besideReviewQueue }}
          onClose={closeHelp}
        />
      )}
    </main>
  );
}

function CanvasNotes({ message, boxesHidden }: { message: string | null; boxesHidden: boolean }) {
  if (!message && !boxesHidden) {
    return null;
  }
  return (
    <div className="canvas-context">
      {message && (
        <span className="smart-box-message" role="status">
          {message}
        </span>
      )}
      {boxesHidden && <span>Some boxes hidden</span>}
    </div>
  );
}

function viewportSize(element: HTMLDivElement | null) {
  if (!element) {
    return DEFAULT_VIEWPORT;
  }
  const bounds = element.getBoundingClientRect();
  return {
    width: bounds.width || element.clientWidth || DEFAULT_VIEWPORT.width,
    height: bounds.height || element.clientHeight || DEFAULT_VIEWPORT.height,
  };
}

function skuPickerPosition(
  box: AnnotationBox,
  transform: SceneTransform,
  viewport: { width: number; height: number },
) {
  const width = 340;
  const comfortableHeight = 600;
  const gap = 12;
  const padding = 12;
  const boxLeft = transform.x + box.x * transform.scale;
  const boxRight = transform.x + (box.x + box.width) * transform.scale;
  const boxTop = transform.y + box.y * transform.scale;
  const preferredLeft = boxRight + gap;
  const left =
    preferredLeft + width <= viewport.width - padding
      ? preferredLeft
      : boxLeft - width - gap;
  const top = Math.max(
    padding,
    Math.min(boxTop, viewport.height - comfortableHeight - padding),
  );
  return {
    left: Math.max(padding, Math.min(left, viewport.width - width - padding)),
    top,
    // The list inside shrinks, so the buttons below it stay in view.
    maxHeight: viewport.height - top - padding,
  };
}

function screenRect(rect: SceneRect, transform: SceneTransform) {
  return {
    left: transform.x + rect.x * transform.scale,
    top: transform.y + rect.y * transform.scale,
    width: rect.width * transform.scale,
    height: rect.height * transform.scale,
  };
}

function isResolvedAnnotation(box: AnnotationBox): boolean {
  return (
    box.lifecycleState === "rejected" ||
    (box.lifecycleState === "verified" && box.reviewState === "accepted")
  );
}

function nextUnresolvedId(
  annotations: AnnotationBox[],
  currentId: string,
): string | null {
  const currentIndex = annotations.findIndex((box) => box.id === currentId);
  const ordered = [
    ...annotations.slice(currentIndex + 1),
    ...annotations.slice(0, Math.max(currentIndex, 0)),
  ];
  return ordered.find((box) => !isResolvedAnnotation(box))?.id ?? null;
}
