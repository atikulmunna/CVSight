import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AnnotationBox, CanvasFixture } from "../canvas/model";
import {
  ReviewApiError,
  type ReviewItem,
  type ReviewQueue,
  type ReviewSignoff,
} from "./api";
import { ReviewWorkspace } from "./ReviewWorkspace";

const VERSION_ID = "11111111-1111-4111-8111-111111111111";
const ANNOTATION_ID = "22222222-2222-4222-8222-222222222222";
const IMAGE_ID = "33333333-3333-4333-8333-333333333333";
const SKU_ID = "44444444-4444-4444-8444-444444444444";
const OTHER_ANNOTATION_ID = "55555555-5555-4555-8555-555555555555";
const THIRD_ANNOTATION_ID = "99999999-9999-4999-8999-999999999999";
const OTHER_IMAGE_ID = "66666666-6666-4666-8666-666666666666";
const DATASET_ID = "88888888-8888-4888-8888-888888888888";
const REFERENCE_ID = "77777777-7777-4777-8777-777777777777";
const UNKNOWN_SKU_ID = "00000000-0000-0000-0000-000000000001";

const mocks = vi.hoisted(() => ({
  loadReviewQueue: vi.fn(),
  submitReviewDecision: vi.fn(),
  approveReviewItems: vi.fn(),
  signOffReview: vi.fn(),
  loadLiveFixture: vi.fn(),
  flush: vi.fn(),
}));

vi.mock("./api", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api")>();
  return {
    ...original,
    loadReviewQueue: mocks.loadReviewQueue,
    submitReviewDecision: mocks.submitReviewDecision,
    approveReviewItems: mocks.approveReviewItems,
    signOffReview: mocks.signOffReview,
  };
});

vi.mock("../canvas/liveFixture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../canvas/liveFixture")>()),
  loadLiveFixture: mocks.loadLiveFixture,
}));
// Like the real canvas, this reads the box to open on only when it mounts.
vi.mock("../canvas/AnnotationWorkspace", () => ({
  AnnotationWorkspace: function Canvas({
    openOnAnnotationId,
    hideBoxList,
    locked,
    username,
    onSaveStateChange,
  }: {
    openOnAnnotationId?: string;
    hideBoxList?: boolean;
    locked?: boolean;
    username?: string;
    onSaveStateChange?: (status: string, flush: () => Promise<boolean>) => void;
  }) {
    const [selected, setSelected] = useState(openOnAnnotationId);
    useLayoutEffect(() => onSaveStateChange?.("saving", mocks.flush), [onSaveStateChange]);
    return (
      <div
        data-testid="review-correction-canvas"
        data-selected={selected}
        data-box-list={hideBoxList ? "hidden" : "shown"}
        data-locked={locked}
        data-username={username}
      >
        <button type="button" onClick={() => setSelected("another-box")}>
          Select another box
        </button>
        <button type="button" onClick={() => onSaveStateChange?.("saved", mocks.flush)}>
          Finish saving
        </button>
      </div>
    );
  },
}));

describe("ReviewWorkspace", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.loadLiveFixture.mockResolvedValue(fixture());
    mocks.submitReviewDecision.mockResolvedValue(undefined);
    mocks.approveReviewItems.mockResolvedValue(undefined);
    mocks.signOffReview.mockResolvedValue(signoff());
    mocks.flush.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("explains how to open a dataset review", () => {
    render(<ReviewWorkspace datasetVersionId={null} />);
    expect(screen.getByText("Open a dataset review")).toBeInTheDocument();
    expect(screen.getByText(/\?version=/)).toBeInTheDocument();
  });

  it("shows a specific missing-version error", async () => {
    mocks.loadReviewQueue.mockRejectedValueOnce(
      new ReviewApiError(404, "dataset_version_not_found"),
    );
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);

    expect(
      await screen.findByText("That dataset version does not exist in the local database."),
    ).toBeInTheDocument();
  });

  it("shows every risk, reuses the correction canvas, and signs off a clear queue", async () => {
    mocks.loadReviewQueue
      .mockResolvedValueOnce(openQueue())
      .mockResolvedValueOnce(clearQueue())
      .mockResolvedValueOnce(signedQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);

    expect(await screen.findByText("Fine-grained hard-pair confusion")).toBeInTheDocument();
    expect(screen.getByText("Label originated from propagation")).toBeInTheDocument();
    expect(await screen.findByTestId("review-correction-canvas")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign off snapshot" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Approve revision" }));
    await waitFor(() =>
      expect(mocks.submitReviewDecision).toHaveBeenCalledWith(
        VERSION_ID,
        expect.objectContaining({ annotationId: ANNOTATION_ID }),
        "approve",
      ),
    );
    expect(await screen.findByText("No blocking review items remain.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Sign off snapshot" }));
    await waitFor(() => expect(mocks.signOffReview).toHaveBeenCalledWith(VERSION_ID, 0));
    expect(await screen.findByText("Snapshot review is signed.")).toBeInTheDocument();
  });

  it("lists unfinished photos and leaves them out only after a confirmation", async () => {
    mocks.loadReviewQueue
      .mockResolvedValueOnce({ ...clearQueue(), ...unfinishedPhotos(3, 5) })
      .mockResolvedValueOnce(signedQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} datasetId={DATASET_ID} />);

    expect(await screen.findByText("3 unfinished photos")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "unfinished-1.jpg" })).toHaveAttribute(
      "href",
      `/projects/${DATASET_ID}/annotate/${OTHER_IMAGE_ID}`,
    );
    expect(screen.getByText("and 2 more")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign off snapshot" })).toBeDisabled();

    const leaveOut = { name: "Leave 3 photos out and sign off" };
    fireEvent.click(screen.getByRole("button", leaveOut));
    expect(screen.getByText(/cannot be undone/)).toBeInTheDocument();
    expect(mocks.signOffReview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", leaveOut));
    fireEvent.click(screen.getByRole("button", { name: "Sign off without 3 photos" }));

    await waitFor(() => expect(mocks.signOffReview).toHaveBeenCalledWith(VERSION_ID, 3));
    expect(await screen.findByText("Snapshot review is signed.")).toBeInTheDocument();
    expect(screen.queryByText("3 unfinished photos")).not.toBeInTheDocument();
  });

  it.each([
    ["risk items remain", { ...openQueue(), ...unfinishedPhotos(1, 5) }],
    ["no photo is finished", { ...clearQueue(), ...unfinishedPhotos(1, 1) }],
  ])("does not offer to leave photos out while %s", async (_label, queue) => {
    mocks.loadReviewQueue.mockResolvedValueOnce(queue);
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} datasetId={DATASET_ID} />);

    expect(await screen.findByText("1 unfinished photo")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Leave 1 photo out/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign off snapshot" })).toBeDisabled();
  });

  it("asks again when the unfinished photos changed before sign-off", async () => {
    mocks.loadReviewQueue
      .mockResolvedValueOnce({ ...clearQueue(), ...unfinishedPhotos(3, 5) })
      .mockResolvedValueOnce({ ...clearQueue(), ...unfinishedPhotos(4, 5) });
    mocks.signOffReview.mockRejectedValueOnce(
      new ReviewApiError(409, "review_signoff_unfinished"),
    );
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} datasetId={DATASET_ID} />);

    fireEvent.click(
      await screen.findByRole("button", { name: "Leave 3 photos out and sign off" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sign off without 3 photos" }));

    expect(
      await screen.findByText("The unfinished photos changed, so nothing was signed. Check them and try again."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Leave 4 photos out and sign off" }),
    ).toBeInTheDocument();
  });

  it("opens the canvas on the queue item, also for two items on one photo", async () => {
    mocks.loadReviewQueue.mockResolvedValueOnce(twoItemQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);

    const canvas = () => screen.getByTestId("review-correction-canvas");
    await waitFor(() => expect(canvas()).toHaveAttribute("data-selected", ANNOTATION_ID));

    fireEvent.click(queueItem(2));
    await waitFor(() =>
      expect(canvas()).toHaveAttribute("data-selected", OTHER_ANNOTATION_ID),
    );

    fireEvent.click(screen.getByRole("button", { name: "Select another box" }));
    expect(canvas()).toHaveAttribute("data-selected", "another-box");
    fireEvent.click(queueItem(2));
    await waitFor(() =>
      expect(canvas()).toHaveAttribute("data-selected", OTHER_ANNOTATION_ID),
    );
  });

  it("tells the canvas whose unsaved edits to keep", async () => {
    mocks.loadReviewQueue.mockResolvedValue(threeItemQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} username="ana" />);

    expect(await screen.findByTestId("review-correction-canvas")).toHaveAttribute(
      "data-username",
      "ana",
    );
  });

  it("tells queue items apart by crop, SKU, and place on the open photo", async () => {
    const queue = twoItemQueue();
    queue.items[0]!.skuName = "Queue Cola 330 ml";
    queue.items[0]!.skuId = SKU_ID;
    queue.items.push({
      ...queue.items[0]!,
      annotationId: THIRD_ANNOTATION_ID,
      imageId: OTHER_IMAGE_ID,
      imageName: "other-shelf.jpg",
    });
    mocks.loadReviewQueue.mockResolvedValueOnce(queue);
    const second = { ...productBox(null), id: OTHER_ANNOTATION_ID, x: 50 };
    mocks.loadLiveFixture.mockResolvedValue(fixture([second, productBox(SKU_ID)]));
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(lineupPayload())));
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await screen.findByTestId("review-correction-canvas");

    expect(within(queueItem(1)).getByText("Queue Cola 330 ml")).toBeInTheDocument();
    expect(within(queueItem(1)).getByText("Row 1, #1 · review-shelf.jpg")).toBeInTheDocument();
    expect(within(queueItem(2)).getByText("Unassigned")).toBeInTheDocument();
    expect(within(queueItem(2)).getByText("Row 1, #2 · review-shelf.jpg")).toBeInTheDocument();
    expect(within(queueItem(3)).getByText("other-shelf.jpg")).toBeInTheDocument();
    const crop = queueItem(2).querySelector("img");
    expect(crop).toHaveAttribute(
      "src",
      `/api/annotations/${OTHER_ANNOTATION_ID}/crop?revision=3`,
    );
    expect(crop).toHaveAttribute("loading", "lazy");
  });

  it("leaves the box list out until the reviewer asks for it, then keeps it", async () => {
    mocks.loadReviewQueue.mockResolvedValueOnce(twoItemQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    const canvas = () => screen.getByTestId("review-correction-canvas");
    await waitFor(() => expect(canvas()).toHaveAttribute("data-box-list", "hidden"));

    fireEvent.click(screen.getByRole("button", { name: "Show box list" }));
    expect(canvas()).toHaveAttribute("data-box-list", "shown");

    fireEvent.click(queueItem(2));
    await waitFor(() =>
      expect(canvas()).toHaveAttribute("data-selected", OTHER_ANNOTATION_ID),
    );
    expect(canvas()).toHaveAttribute("data-box-list", "shown");
    fireEvent.click(screen.getByRole("button", { name: "Hide box list" }));
    expect(canvas()).toHaveAttribute("data-box-list", "hidden");
  });

  it("moves through the queue and decides from the keyboard", async () => {
    mocks.loadReviewQueue.mockResolvedValue(threeItemQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));

    await press("ArrowUp");
    expect(queueItem(1)).toHaveClass("is-selected");
    await press("ArrowDown");
    expect(queueItem(2)).toHaveClass("is-selected");

    await press("x");
    expect(decisions()).toEqual([[OTHER_ANNOTATION_ID, "flag"]]);
    expect(queueItem(3)).toHaveClass("is-selected");

    await press("Y");
    expect(decisions()).toEqual([
      [OTHER_ANNOTATION_ID, "flag"],
      [THIRD_ANNOTATION_ID, "approve"],
    ]);
    expect(queueItem(2)).toHaveClass("is-selected");
  });

  it.each([
    ["stale_revision", 409, /^This box changed/],
    ["review_item_not_found", 404, /^This box changed/],
    ["review_version_frozen", 409, /^This version was signed off/],
    ["review_service_unavailable", 503, /^The decision could not be saved/],
  ])("says why a decision failed: %s", async (code, status, message) => {
    mocks.loadReviewQueue.mockResolvedValue(threeItemQueue());
    mocks.submitReviewDecision.mockRejectedValue(new ReviewApiError(status, code));
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));

    await press("Y");

    expect(screen.getByText(message)).toBeInTheDocument();
    expect(queueItem(1)).toHaveClass("is-selected");
  });

  it("ignores decision keys while typing, held down, or combined with others", async () => {
    mocks.loadReviewQueue.mockResolvedValue(threeItemQueue());
    render(
      <>
        <input aria-label="Notes" />
        <ReviewWorkspace datasetVersionId={VERSION_ID} />
      </>,
    );
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));

    await press("y", { repeat: true });
    await press("y", { ctrlKey: true });
    await press("y", { metaKey: true });
    await press("x", { altKey: true });
    await press("y", {}, screen.getByLabelText("Notes"));
    await press("ArrowDown", {}, screen.getByLabelText("SKU"));
    const dialog = document.body.appendChild(document.createElement("div"));
    dialog.setAttribute("aria-modal", "true");
    await press("y");
    dialog.remove();

    expect(decisions()).toEqual([]);
    expect(queueItem(1)).toHaveClass("is-selected");
  });

  it("filters the queue and opens an item that is shown", async () => {
    mocks.loadReviewQueue.mockResolvedValue(threeItemQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));
    expect(screen.queryByRole("button", { name: /^Approve \d/ })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("SKU"), { target: { value: SKU_ID } });

    await waitFor(() =>
      expect(screen.getByTestId("review-correction-canvas")).toHaveAttribute(
        "data-selected",
        OTHER_ANNOTATION_ID,
      ),
    );
    expect(queueItem(1)).toHaveClass("is-selected");
    expect(within(queueItem(1)).getByText("Queue Cola 330 ml")).toBeInTheDocument();
    expect(screen.queryByText("Unassigned")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "manual_flag" } });
    await waitFor(() => expect(screen.getAllByRole("button", { name: /Risk score/ })).toHaveLength(1));
  });

  it("frees the keys and keeps the open item in view after filtering", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    mocks.loadReviewQueue.mockResolvedValue(threeItemQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));
    await press("ArrowDown");
    scrollIntoView.mockClear();

    const sku = screen.getByLabelText("SKU");
    sku.focus();
    await act(async () => {
      fireEvent.change(sku, { target: { value: SKU_ID } });
    });

    expect(sku).not.toHaveFocus();
    expect(queueItem(1)).toHaveClass("is-selected");
    expect(scrollIntoView).toHaveBeenCalled();
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });

  it("keeps the filter when edits cannot be saved", async () => {
    mocks.loadReviewQueue.mockResolvedValue(threeItemQueue());
    mocks.flush.mockResolvedValue(false);
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));

    await act(async () => {
      fireEvent.change(screen.getByLabelText("SKU"), { target: { value: SKU_ID } });
    });

    expect(screen.getByLabelText("SKU")).toHaveValue("");
    expect(screen.getAllByRole("button", { name: /Risk score/ })).toHaveLength(3);
  });

  it("approves the shown boxes together after a confirmation, except flagged ones", async () => {
    const queue = threeItemQueue();
    mocks.loadReviewQueue
      .mockResolvedValueOnce(queue)
      .mockResolvedValueOnce({ ...queue, items: [queue.items[0]!, queue.items[2]!] });
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));
    await act(async () => {
      fireEvent.change(screen.getByLabelText("SKU"), { target: { value: SKU_ID } });
    });
    expect(
      screen.getByText("1 flagged box or hard pair needs its own decision."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve 1 shown" }));
    expect(mocks.approveReviewItems).not.toHaveBeenCalled();
    await press("y");
    await press("ArrowDown");
    expect(decisions()).toEqual([]);
    expect(queueItem(1)).toHaveClass("is-selected");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve 1 shown" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve 1 box" }));
    });

    expect(mocks.approveReviewItems).toHaveBeenCalledExactlyOnceWith(VERSION_ID, [
      expect.objectContaining({ annotationId: OTHER_ANNOTATION_ID }),
    ]);
    expect(screen.getByRole("status")).toHaveTextContent("1 box approved.");
    expect(screen.getByTestId("review-correction-canvas")).toHaveAttribute(
      "data-selected",
      THIRD_ANNOTATION_ID,
    );
    await press("ArrowDown");
    fireEvent.click(queueItem(1));
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
  });

  it.each([
    ["stale_revision", 409, "Some of these boxes changed, so none were approved. Check the list and try again."],
    ["review_service_unavailable", 503, "The boxes could not be approved. Try again."],
  ])("says that nothing was approved after %s", async (code, status, message) => {
    mocks.loadReviewQueue.mockResolvedValue(threeItemQueue());
    mocks.approveReviewItems.mockRejectedValue(new ReviewApiError(status, code));
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));
    await act(async () => {
      fireEvent.change(screen.getByLabelText("SKU"), { target: { value: SKU_ID } });
    });

    fireEvent.click(screen.getByRole("button", { name: "Approve 1 shown" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve 1 box" }));
    });

    expect(screen.getByText(message)).toBeInTheDocument();
    expect(mocks.loadReviewQueue).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps the open item with its own photo until the next photo has loaded", async () => {
    mocks.loadReviewQueue.mockResolvedValueOnce(twoItemQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    const canvas = await screen.findByTestId("review-correction-canvas");

    let finishLoading: (value: CanvasFixture) => void = () => {};
    mocks.loadLiveFixture.mockReturnValueOnce(
      new Promise<CanvasFixture>((resolve) => {
        finishLoading = resolve;
      }),
    );
    fireEvent.click(queueItem(2));

    expect(canvas).toHaveAttribute("data-selected", ANNOTATION_ID);
    expect(queueItem(1)).toHaveClass("is-selected");
    expect(queueItem(1)).toBeDisabled();
    expect(screen.getByRole("button", { name: "Approve revision" })).toBeDisabled();

    await act(async () => finishLoading(fixture()));
    expect(queueItem(2)).toHaveClass("is-selected");
    expect(queueItem(1)).toBeEnabled();
    expect(screen.getByTestId("review-correction-canvas")).toHaveAttribute(
      "data-selected",
      OTHER_ANNOTATION_ID,
    );
  });

  it("does nothing else while canvas edits cannot be saved", async () => {
    mocks.loadReviewQueue.mockResolvedValue(twoItemQueue());
    mocks.flush.mockResolvedValue(false);
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await screen.findByTestId("review-correction-canvas");
    const message = "Changes could not be saved, so this photo stays open.";

    const buttons = [
      queueItem(2),
      ...["Approve revision", "Flag", "Refresh queue"].map((name) =>
        screen.getByRole("button", { name }),
      ),
    ];
    for (const button of buttons) {
      fireEvent.click(button);
      expect(await screen.findByText(message)).toBeInTheDocument();
      await waitFor(() => expect(button).toBeEnabled());
    }
    expect(mocks.submitReviewDecision).not.toHaveBeenCalled();
    expect(mocks.loadReviewQueue).toHaveBeenCalledTimes(1);
    expect(mocks.loadLiveFixture).toHaveBeenCalledTimes(1);
    expect(queueItem(1)).toHaveClass("is-selected");

    fireEvent.click(screen.getByRole("button", { name: "Finish saving" }));
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it("saves canvas edits before it sends a decision", async () => {
    mocks.loadReviewQueue.mockResolvedValue(twoItemQueue());
    let finishSaving: (saved: boolean) => void = () => {};
    mocks.flush.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finishSaving = resolve;
      }),
    );
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await screen.findByTestId("review-correction-canvas");

    fireEvent.click(screen.getByRole("button", { name: "Approve revision" }));
    await act(async () => {});
    expect(mocks.submitReviewDecision).not.toHaveBeenCalled();

    await act(async () => finishSaving(true));
    expect(mocks.submitReviewDecision).toHaveBeenCalledTimes(1);
  });

  it("takes no canvas edits while a decision is on its way", async () => {
    mocks.loadReviewQueue.mockResolvedValue(twoItemQueue());
    let finishDecision: () => void = () => {};
    mocks.submitReviewDecision.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishDecision = resolve;
      }),
    );
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    const canvas = await screen.findByTestId("review-correction-canvas");
    expect(canvas).toHaveAttribute("data-locked", "false");

    fireEvent.click(screen.getByRole("button", { name: "Approve revision" }));
    await waitFor(() => expect(mocks.submitReviewDecision).toHaveBeenCalledTimes(1));
    expect(canvas).toHaveAttribute("data-locked", "true");

    await act(async () => finishDecision());
    expect(screen.getByTestId("review-correction-canvas")).toHaveAttribute(
      "data-locked",
      "false",
    );
  });

  it("lets the app save canvas edits before it leaves the review", async () => {
    mocks.loadReviewQueue.mockResolvedValue(openQueue());
    mocks.flush.mockResolvedValue(false);
    const onSaveReady = vi.fn();
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} onSaveReady={onSaveReady} />);
    await screen.findByTestId("review-correction-canvas");

    let saved: boolean | undefined;
    await act(async () => {
      saved = await onSaveReady.mock.lastCall![0]();
    });

    expect(saved).toBe(false);
    expect(screen.getByText(/this photo stays open/)).toBeInTheDocument();
  });

  it("stays on the open item when the next photo cannot load", async () => {
    mocks.loadReviewQueue.mockResolvedValueOnce(twoItemQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await screen.findByTestId("review-correction-canvas");

    mocks.loadLiveFixture.mockRejectedValueOnce(new Error("unavailable"));
    fireEvent.click(queueItem(2));

    expect(await screen.findByText("Review image unavailable")).toBeInTheDocument();
    expect(queueItem(1)).toHaveClass("is-selected");
    expect(screen.getByTestId("review-correction-canvas")).toHaveAttribute(
      "data-selected",
      ANNOTATION_ID,
    );
  });

  it("lists the queue even when its first photo cannot load", async () => {
    mocks.loadReviewQueue.mockResolvedValue(twoItemQueue());
    mocks.loadLiveFixture.mockRejectedValueOnce(new Error("unavailable"));
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);

    expect(await screen.findByText("Review image unavailable")).toBeInTheDocument();
    expect(screen.queryByTestId("review-correction-canvas")).not.toBeInTheDocument();

    fireEvent.click(queueItem(2));
    await waitFor(() => expect(queueItem(2)).toHaveClass("is-selected"));
    expect(screen.queryByText("Review image unavailable")).not.toBeInTheDocument();
  });

  it("keeps the filter when the first photo it shows cannot load", async () => {
    mocks.loadReviewQueue.mockResolvedValue(threeItemQueue());
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));

    mocks.loadLiveFixture.mockRejectedValueOnce(new Error("unavailable"));
    await act(async () => {
      fireEvent.change(screen.getByLabelText("SKU"), { target: { value: SKU_ID } });
    });

    expect(screen.getByText("Review image unavailable")).toBeInTheDocument();
    expect(screen.getByLabelText("SKU")).toHaveValue("");
    expect(queueItem(1)).toHaveClass("is-selected");
  });

  it("closes a decided item when the next photo cannot load", async () => {
    const queue = threeItemQueue();
    mocks.loadReviewQueue
      .mockResolvedValueOnce(queue)
      .mockResolvedValue({ ...queue, items: queue.items.slice(1) });
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);
    await waitFor(() => expect(queueItem(1)).toHaveClass("is-selected"));

    mocks.loadLiveFixture.mockRejectedValueOnce(new Error("unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "Approve revision" }));
    expect(await screen.findByText("Review image unavailable")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Risk score/ })).toHaveLength(2);
    expect(screen.queryByTestId("review-correction-canvas")).not.toBeInTheDocument();

    await press("x");
    expect(decisions()).toEqual([[ANNOTATION_ID, "approve"]]);

    await act(async () => {
      fireEvent.click(queueItem(1));
    });
    expect(queueItem(1)).toHaveClass("is-selected");
    expect(screen.queryByText("Review image unavailable")).not.toBeInTheDocument();
  });

  it("lines up every accepted box with the SKU next to its reference photo", async () => {
    const fetcher = vi.fn(async () => jsonResponse(lineupPayload()));
    vi.stubGlobal("fetch", fetcher);
    mocks.loadReviewQueue.mockResolvedValueOnce(openQueue({ skuId: SKU_ID }));
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);

    expect(await screen.findByText("Lineup Cola 330 ml")).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledWith(
      `/api/dataset-versions/${VERSION_ID}/sku-lineup?sku_id=${SKU_ID}`,
      expect.anything(),
    );
    expect(screen.getByAltText("Reference photo cola-front.jpg")).toHaveAttribute(
      "src",
      `/api/sku-reference-images/${REFERENCE_ID}/media/thumbnail`,
    );
    const current = screen.getByAltText("This box on review-shelf.jpg");
    expect(current).toHaveAttribute("src", `/api/annotations/${ANNOTATION_ID}/crop?revision=3`);
    expect(current).toHaveAttribute("loading", "lazy");
    expect(current.closest("figure")).toHaveClass("is-current");
    expect(screen.getByAltText("Box on other-shelf.jpg")).toHaveAttribute(
      "src",
      `/api/annotations/${OTHER_ANNOTATION_ID}/crop?revision=2`,
    );
    expect(screen.queryByAltText("Box on review-shelf.jpg")).not.toBeInTheDocument();
    expect(screen.getByText("Showing the first 2 accepted boxes with this SKU.")).toBeInTheDocument();
  });

  it("says plainly when no other box carries the SKU", async () => {
    const onlyThisBox = { ...lineupPayload(), truncated: false };
    onlyThisBox.items = [onlyThisBox.items[0]!];
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(onlyThisBox)));
    mocks.loadReviewQueue.mockResolvedValueOnce(openQueue({ skuId: SKU_ID }));
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);

    expect(
      await screen.findByText("No other accepted box in this version carries this SKU yet."),
    ).toBeInTheDocument();
    expect(screen.getByAltText("This box on review-shelf.jpg")).toBeInTheDocument();
    expect(screen.queryByText(/Showing the first/)).not.toBeInTheDocument();
  });

  it("keeps the current box and says so when the lineup cannot load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ detail: { code: "review_service_unavailable" } }, 503)),
    );
    mocks.loadReviewQueue.mockResolvedValueOnce(openQueue({ skuId: SKU_ID }));
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);

    expect(
      await screen.findByText("Other boxes with this SKU could not be loaded."),
    ).toBeInTheDocument();
    expect(screen.getByAltText("This box on review-shelf.jpg")).toBeInTheDocument();
    expect(screen.queryByText("Lineup Cola 330 ml")).not.toBeInTheDocument();
  });

  it.each([
    ["an unassigned product", {}],
    ["the Unknown placeholder SKU", { skuId: UNKNOWN_SKU_ID, skuName: "Unknown / Other" }],
    ["a gap", { classType: "gap" as const }],
  ])("shows no lineup for %s", async (_label, item) => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    mocks.loadReviewQueue.mockResolvedValueOnce(openQueue(item));
    render(<ReviewWorkspace datasetVersionId={VERSION_ID} />);

    expect(await screen.findByTestId("review-correction-canvas")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "SKU lineup" })).not.toBeInTheDocument();
    expect(fetcher).not.toHaveBeenCalled();
  });
});

function lineupPayload() {
  return {
    dataset_version_id: VERSION_ID,
    sku: {
      id: SKU_ID,
      name: "Lineup Cola 330 ml",
      reference_images: [
        {
          id: REFERENCE_ID,
          original_filename: "cola-front.jpg",
          thumbnail_url: `/api/sku-reference-images/${REFERENCE_ID}/media/thumbnail`,
        },
      ],
    },
    items: [
      {
        annotation_id: ANNOTATION_ID,
        revision: 3,
        image_id: IMAGE_ID,
        image_name: "review-shelf.jpg",
        crop_url: `/api/annotations/${ANNOTATION_ID}/crop?revision=3`,
      },
      {
        annotation_id: OTHER_ANNOTATION_ID,
        revision: 2,
        image_id: OTHER_IMAGE_ID,
        image_name: "other-shelf.jpg",
        crop_url: `/api/annotations/${OTHER_ANNOTATION_ID}/crop?revision=2`,
      },
    ],
    truncated: true,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function productBox(skuId: string | null): AnnotationBox {
  return {
    id: ANNOTATION_ID,
    serverId: ANNOTATION_ID,
    imageId: IMAGE_ID,
    revision: 3,
    x: 10,
    y: 10,
    width: 20,
    height: 30,
    polygon: null,
    classType: "product",
    state: "verified",
    lifecycleState: "verified",
    reviewState: "accepted",
    sku: skuId ? "Lineup Cola 330 ml" : "Unknown SKU",
    skuId,
    confidence: null,
    occluded: false,
    truncated: false,
    shelfRow: null,
    imageIndex: 0,
  };
}

function openQueue(item: Partial<ReviewItem> = {}): ReviewQueue {
  return {
    datasetVersionId: VERSION_ID,
    status: "open",
    totalRiskItems: 1,
    unresolvedCount: 1,
    resolvedCount: 0,
    imageCount: 1,
    unfinishedImageCount: 0,
    unfinishedImages: [],
    signoff: null,
    items: [
      {
        annotationId: ANNOTATION_ID,
        annotationRevision: 3,
        imageId: IMAGE_ID,
        imageName: "review-shelf.jpg",
        imageUrl: `/api/images/${IMAGE_ID}/media/canonical`,
        classType: "product",
        skuId: null,
        skuName: null,
        riskScore: 160,
        needsOwnDecision: false,
        resolved: false,
        riskReasons: [
          {
            code: "hard_pair_confusion",
            label: "Fine-grained hard-pair confusion",
            weight: 100,
            blocking: true,
          },
          {
            code: "propagated_origin",
            label: "Label originated from propagation",
            weight: 60,
            blocking: true,
          },
        ],
        ...item,
      },
    ],
  };
}

function twoItemQueue(): ReviewQueue {
  const queue = openQueue();
  return {
    ...queue,
    totalRiskItems: 2,
    unresolvedCount: 2,
    items: [...queue.items, { ...queue.items[0]!, annotationId: OTHER_ANNOTATION_ID }],
  };
}

// An unassigned box, then two of one SKU, the last of them flagged.
function threeItemQueue(): ReviewQueue {
  const queue = twoItemQueue();
  const [first, second] = queue.items as [ReviewItem, ReviewItem];
  const cola = { ...second, skuId: SKU_ID, skuName: "Queue Cola 330 ml" };
  const flagged: ReviewItem = {
    ...cola,
    annotationId: THIRD_ANNOTATION_ID,
    needsOwnDecision: true,
    riskReasons: [
      { code: "manual_flag", label: "Reviewer flag", weight: 120, blocking: true },
    ],
  };
  return { ...queue, totalRiskItems: 3, unresolvedCount: 3, items: [first, cola, flagged] };
}

async function press(
  key: string,
  modifiers: KeyboardEventInit = {},
  target: Element = document.body,
) {
  await act(async () => {
    fireEvent.keyDown(target, { key, ...modifiers });
  });
}

function decisions() {
  return mocks.submitReviewDecision.mock.calls.map(([, item, decision]) => [
    item.annotationId,
    decision,
  ]);
}

function unfinishedPhotos(count: number, imageCount: number) {
  return {
    imageCount,
    unfinishedImageCount: count,
    unfinishedImages: [{ imageId: OTHER_IMAGE_ID, imageName: "unfinished-1.jpg" }],
  };
}

function queueItem(rank: number): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(`^${rank}\\D.*Risk score`) });
}

function clearQueue(): ReviewQueue {
  return {
    ...openQueue(),
    unresolvedCount: 0,
    resolvedCount: 1,
    items: [],
  };
}

function signedQueue(): ReviewQueue {
  return {
    ...clearQueue(),
    status: "signed",
    signoff: signoff(),
  };
}

function signoff(): ReviewSignoff {
  return {
    datasetVersionId: VERSION_ID,
    signedBy: "reviewer:local",
    signedAt: "2026-08-09T12:00:00Z",
    reviewedAnnotationCount: 1,
    riskItemCount: 1,
    leftOutImageCount: 0,
  };
}

function fixture(annotations: AnnotationBox[] = []): CanvasFixture {
  return {
    name: "review-shelf.jpg",
    projectType: "object_detection",
    width: 100,
    height: 80,
    images: [
      {
        id: IMAGE_ID,
        url: `/api/images/${IMAGE_ID}/media/canonical`,
        x: 0,
        y: 0,
        width: 100,
        height: 80,
      },
    ],
    annotations,
  };
}
