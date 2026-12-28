import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";

const PHOTO_ID = "11111111-1111-4111-8111-111111111111";
const NEXT_ID = "44444444-4444-4444-8444-444444444444";
const DATASET_ID = "55555555-5555-4555-8555-555555555555";

function photoAddress(imageId: string) {
  return `/projects/${DATASET_ID}/annotate/${imageId}`;
}

afterEach(() => {
  localStorage.clear();
  window.history.replaceState({}, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("App health", () => {
  it("renders the annotation shell and reports a healthy API", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "ok", service: "shelfsight-api" }),
      }),
    );

    render(<App />);

    expect(document.querySelector(".brand-mark")).toHaveAttribute(
      "src",
      "/cvsight-mark.svg",
    );
    expect(screen.getByText("Verify boxes")).toBeInTheDocument();
    expect(screen.getByLabelText("Shelf annotation canvas")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("API online")).toBeInTheDocument());
  });

  it("reports an unavailable API without exposing an error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("private network error")));

    render(<App />);

    await waitFor(() => expect(screen.getByText("API unavailable")).toBeInTheDocument());
    expect(screen.queryByText("private network error")).not.toBeInTheDocument();
  });

  it("rejects an unexpected health response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "ok", service: "other-service" }),
      }),
    );

    render(<App />);

    await waitFor(() => expect(screen.getByText("API unavailable")).toBeInTheDocument());
  });

  it("shows whether the SAM service answers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        if (String(input) === "/api/health") {
          return Promise.resolve({
            ok: true,
            json: async () => ({ status: "ok", service: "shelfsight-api" }),
          });
        }
        if (String(input) === "/api/segmenter/status") {
          return Promise.resolve({ ok: true, json: async () => ({ state: "unreachable" }) });
        }
        return Promise.reject(new TypeError("offline"));
      }),
    );
    render(<App />);

    expect(await screen.findByText("SAM unreachable")).toHaveClass("sam-status", "unreachable");
  });

  it("switches between verification and the SKU catalog", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        if (String(input) === "/api/health") {
          return Promise.resolve({
            ok: true,
            json: async () => ({ status: "ok", service: "shelfsight-api" }),
          });
        }
        return Promise.reject(new TypeError("catalog unavailable"));
      }),
    );
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "SKU catalog" }));
    expect(await screen.findByLabelText("SKU catalog search")).toBeInTheDocument();
    expect(
      await screen.findByText(
        "API unavailable. Showing the read-only 2,001 SKU fixture",
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Verify boxes" }));
    expect(await screen.findByLabelText("Shelf annotation canvas")).toBeInTheDocument();
  });

  it("opens the explicit SKU assignment workspace", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        if (String(input) === "/api/health") {
          return Promise.resolve({
            ok: true,
            json: async () => ({ status: "ok", service: "shelfsight-api" }),
          });
        }
        return Promise.reject(new TypeError("catalog unavailable"));
      }),
    );
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "Assign SKUs" }));

    expect(await screen.findByLabelText("SKU assignment search")).toBeInTheDocument();
    expect(screen.getByText("0/225 assigned")).toBeInTheDocument();
    expect(screen.getByLabelText("Close SKU picker")).toBeInTheDocument();
    expect(document.querySelector(".sku-picker-popover")).toBeInTheDocument();
  });

  it("opens the quality review workspace", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "ok", service: "shelfsight-api" }),
      }),
    );
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "Review QA" }));

    expect(await screen.findByText("Open a dataset review")).toBeInTheDocument();
    expect(screen.getByText("Blocking risks must be cleared")).toBeInTheDocument();
  });

  it("opens the analytics workspace", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "ok", service: "shelfsight-api" }),
      }),
    );
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "Analytics" }));

    expect(await screen.findByText("Open an immutable snapshot")).toBeInTheDocument();
    expect(screen.getByText("Verified snapshot metrics")).toBeInTheDocument();
  });

  it("opens quality review directly from a dataset version URL", () => {
    window.history.replaceState(
      {},
      "",
      "/?version=11111111-1111-4111-8111-111111111111",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "ok", service: "shelfsight-api" }),
      }),
    );

    render(<App />);

    expect(screen.getByText("Quality review")).toBeInTheDocument();
    expect(screen.queryByLabelText("Shelf annotation canvas")).not.toBeInTheDocument();
  });

  it("opens a live database image from the image query parameter", async () => {
    const imageId = "11111111-1111-4111-8111-111111111111";
    const annotationId = "22222222-2222-4222-8222-222222222222";
    window.history.replaceState({}, "", `/?image=${imageId}`);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/health") {
          return Promise.resolve({
            ok: true,
            json: async () => ({ status: "ok", service: "shelfsight-api" }),
          });
        }
        if (url === `/api/images/${imageId}`) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              id: imageId,
              original_filename: "live-shelf.jpg",
              width: 100,
              height: 80,
              canonical_url: `/api/images/${imageId}/media/canonical`,
            }),
          });
        }
        if (url === `/api/images/${imageId}/annotations`) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              annotations: [
                {
                  id: annotationId,
                  image_id: imageId,
                  revision: 1,
                  x: 10,
                  y: 10,
                  width: 20,
                  height: 30,
                  class_type: "product",
                  lifecycle_state: "proposed",
                  review_state: "unreviewed",
                  source: "model",
                  sku_id: null,
                  confidence: 0.8,
                  occluded: false,
                  truncated: false,
                  shelf_row: 0,
                },
              ],
            }),
          });
        }
        return Promise.reject(new Error(`unexpected request: ${url}`));
      }),
    );

    render(<App />);

    expect(await screen.findByText("retail-q3-audit / live-shelf.jpg")).toBeInTheDocument();
    expect(screen.getByText("0/1 verified")).toBeInTheDocument();
    expect(screen.queryByText("Image workspace unavailable")).not.toBeInTheDocument();
  });

  it("shows no boxes until the requested photo has loaded", async () => {
    const imageId = "11111111-1111-4111-8111-111111111111";
    const load = liveImageFetch(imageId, "verified", "accepted");
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      await answered;
      return load(input, init);
    });
    render(<App imageId={imageId} projectLabel="Pilot project" datasetId={DATASET_ID} />);

    expect(screen.getByRole("status")).toHaveTextContent("Loading photo");
    expect(screen.getByRole("link", { name: "Pilot project" })).toHaveAttribute(
      "href",
      `/projects/${DATASET_ID}/images`,
    );
    expect(document.title).toBe("Verify boxes - Pilot project - CVSight");
    expect(screen.queryByLabelText("Shelf annotation canvas")).not.toBeInTheDocument();
    expect(screen.queryByText(/verified$/)).not.toBeInTheDocument();

    answer();
    expect(await screen.findByText("pilot-shelf.jpg")).toBeInTheDocument();
    expect(document.title).toBe("pilot-shelf.jpg - Verify boxes - Pilot project - CVSight");
    expect(screen.getByText("1/1 verified")).toBeInTheDocument();
    expect(screen.queryByText("Loading photo")).not.toBeInTheDocument();
  });

  it.each([
    ["the verify workspace", "verify"],
    ["the propagate workspace", "propagate"],
  ] as const)("offers to try again when a photo cannot load in %s", async (_name, workspace) => {
    const imageId = "11111111-1111-4111-8111-111111111111";
    const load = liveImageFetch(imageId, "verified", "accepted");
    let online = false;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      online ? load(input, init) : Promise.reject(new TypeError("offline")),
    );
    render(<App imageId={imageId} initialWorkspace={workspace} />);

    const failure = await screen.findByRole("alert");
    expect(failure).toHaveTextContent("This photo could not be loaded");
    expect(screen.queryByLabelText("Shelf annotation canvas")).not.toBeInTheDocument();
    expect(screen.queryByText("Label propagation")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Accept/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be loaded");

    online = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("retail-q3-audit / pilot-shelf.jpg")).toBeInTheDocument();
  });

  it("keeps the other workspaces open when the photo cannot load", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    render(<App imageId="11111111-1111-4111-8111-111111111111" />);
    await screen.findByRole("alert");

    fireEvent.click(screen.getByRole("button", { name: "SKU catalog" }));
    expect(screen.getByLabelText("SKU catalog search")).toBeInTheDocument();
    expect(screen.queryByText("This photo could not be loaded")).not.toBeInTheDocument();
  });

  it("marks a routed project image reviewed once every box is decided", async () => {
    const imageId = "11111111-1111-4111-8111-111111111111";
    const fetcher = liveImageFetch(imageId, "verified", "accepted");
    vi.stubGlobal("fetch", fetcher);

    render(<App imageId={imageId} />);

    const button = await screen.findByRole("button", { name: "Mark reviewed" });
    expect(screen.getByRole("region", { name: "Image review" })).toHaveTextContent(
      "pilot-shelf.jpg",
    );
    fireEvent.click(button);

    expect(
      await screen.findByRole("button", { name: "Image reviewed" }),
    ).toBeDisabled();
    expect(fetcher).toHaveBeenCalledWith(
      `/api/images/${imageId}/reviewed`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("takes no edits while the photo is being marked reviewed", async () => {
    const load = liveImageFetch(PHOTO_ID, "verified", "accepted");
    let answerReview: () => void = () => {};
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/reviewed")
        ? new Promise((resolve) => {
            answerReview = () => resolve(load(input, init));
          })
        : load(input, init),
    );
    render(<App imageId={PHOTO_ID} />);
    const button = await screen.findByRole("button", { name: "Mark reviewed" });
    const canvas = screen.getByLabelText("Shelf annotation canvas");
    expect(canvas.closest("[inert]")).toBeNull();

    await act(async () => {
      fireEvent.click(button);
    });
    expect(canvas.closest("[inert]")).not.toBeNull();

    await act(async () => answerReview());
    expect(await screen.findByRole("button", { name: "Image reviewed" })).toBeDisabled();
    expect(canvas.closest("[inert]")).toBeNull();
  });

  it("keeps review blocked while a routed image has undecided boxes", async () => {
    const imageId = "11111111-1111-4111-8111-111111111111";
    vi.stubGlobal("fetch", liveImageFetch(imageId, "proposed", "unreviewed"));

    render(<App imageId={imageId} />);

    expect(
      await screen.findByRole("button", { name: "1 decision remaining" }),
    ).toBeDisabled();
  });

  it("moves between project photos and marks one reviewed before the next", async () => {
    const imageId = "11111111-1111-4111-8111-111111111111";
    const previous = "33333333-3333-4333-8333-333333333333";
    const next = "44444444-4444-4444-8444-444444444444";
    const versionId = "66666666-6666-4666-8666-666666666666";
    const fetcher = liveImageFetch(imageId, "verified", "accepted", {
      previous_id: previous,
      next_id: next,
      position: 2,
      total: 3,
    });
    vi.stubGlobal("fetch", fetcher);

    render(
      <App
        imageId={imageId}
        datasetId={DATASET_ID}
        datasetVersionId={versionId}
        initialWorkspace="verify"
      />,
    );

    expect(await screen.findByLabelText("Photo position")).toHaveTextContent("2 of 3");
    fireEvent.click(screen.getByRole("link", { name: "Previous" }));
    await waitFor(() => expect(window.location.pathname).toBe(photoAddress(previous)));

    fireEvent.click(await screen.findByRole("button", { name: "Mark reviewed and next" }));
    await waitFor(() => expect(window.location.pathname).toBe(photoAddress(next)));
    expect(fetcher).toHaveBeenCalledWith(
      `/api/images/${imageId}/reviewed`,
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("stays on a photo whose edits cannot be saved, and says so", async () => {
    const photo = await openEditedPhoto(() => Promise.resolve({ ok: false, status: 500 }));
    const message = "Changes could not be saved, so this photo stays open.";

    const leaving = ["Next", "Previous", "SKU catalog", /^Pilot project/, "CVSight projects"];
    for (const control of [
      ...leaving.map((name) => screen.getByRole("link", { name })),
      screen.getByRole("button", { name: "Sign out" }),
    ]) {
      fireEvent.click(control);
      expect(await screen.findByText(message)).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.getByRole("link", { name: "Next" })).not.toHaveAttribute("aria-disabled"),
      );
    }
    expect(window.location.pathname).toBe("/");
    expect(photo.onLogout).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Shelf annotation canvas")).toBeInTheDocument();

    photo.answerSaves(() => photo.saved);
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));
    await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("link", { name: "Next" }));
    await waitFor(() => expect(window.location.pathname).toBe(photoAddress(NEXT_ID)));
  });

  it.each(["Next", "Assign SKUs"])("lets a running save finish before %s", async (name) => {
    let finishSave: (value: unknown) => void = () => {};
    const photo = await openEditedPhoto(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));
    fireEvent.click(screen.getByRole("link", { name }));
    await act(async () => {});
    expect(window.location.pathname).toBe("/");
    expect(screen.getByRole("link", { name: "Verify boxes" })).toHaveClass("is-active");

    await act(async () => finishSave(await photo.saved));

    if (name === "Next") {
      expect(window.location.pathname).toBe(photoAddress(NEXT_ID));
    } else {
      expect(window.location.pathname).toBe(`${photoAddress(PHOTO_ID)}/assign`);
      expect(screen.getByRole("link", { name })).toHaveClass("is-active");
    }
    // Nothing is left to send, so the next workspace cannot repeat the edit.
    expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!).pending).toEqual([]);
  });

  it("keeps unsaved edits under the account that is signed in", async () => {
    await openEditedPhoto(() => Promise.reject(new TypeError("offline")));

    expect(Object.keys(localStorage)).toContainEqual(
      expect.stringMatching(`^shelfsight:annotation-draft:ana:.*${PHOTO_ID}`),
    );
  });

  it("takes unsaved edits along between the two workspaces of one photo", async () => {
    await openEditedPhoto(() => Promise.reject(new TypeError("offline")));

    fireEvent.click(screen.getByRole("link", { name: "Assign SKUs" }));

    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Assign SKUs" })).toHaveClass("is-active"),
    );
    expect(screen.queryByText(/this photo stays open/)).not.toBeInTheDocument();
    expect(screen.getByText("Recovered local work")).toBeInTheDocument();
  });

  it("gives the photo's tabs and neighbors addresses of their own", async () => {
    await openEditedPhoto(() => Promise.reject(new TypeError("offline")));

    const addresses = within(screen.getByRole("navigation", { name: "Workspace" }))
      .getAllByRole("link")
      .map((tab) => [tab.textContent, tab.getAttribute("href")]);
    expect(addresses).toEqual([
      ["Verify boxes", photoAddress(PHOTO_ID)],
      ["Assign SKUs", `${photoAddress(PHOTO_ID)}/assign`],
      ["Propagate", `${photoAddress(PHOTO_ID)}/propagate`],
      ["Review QA", `/projects/${DATASET_ID}/review`],
      ["SKU catalog", `/projects/${DATASET_ID}/catalog`],
      ["Analytics", `/projects/${DATASET_ID}/analytics`],
    ]);
    expect(screen.getByRole("link", { name: "Next" })).toHaveAttribute(
      "href",
      photoAddress(NEXT_ID),
    );
  });

  it("saves before leaving a photo that was opened outside a project", async () => {
    window.history.replaceState({}, "", `/?image=${PHOTO_ID}`);
    const load = liveImageFetch(PHOTO_ID, "verified", "accepted");
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).startsWith("/api/annotations/")
        ? Promise.resolve({ ok: false, status: 500, json: async () => null })
        : load(input, init),
    );
    render(<App />);
    fireEvent.keyDown(await screen.findByLabelText("Shelf annotation canvas"), {
      key: "ArrowRight",
      altKey: true,
    });

    fireEvent.click(screen.getByRole("link", { name: "CVSight projects" }));

    expect(
      await screen.findByText("The server could not save. Your changes are kept on this device."),
    ).toBeInTheDocument();
    expect(window.location.search).toBe(`?image=${PHOTO_ID}`);
  });

  it("says why a photo opened outside a project stays open", async () => {
    window.history.replaceState({}, "", `/?image=${PHOTO_ID}`);
    const load = liveImageFetch(PHOTO_ID, "verified", "accepted");
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).startsWith("/api/annotations/")
        ? Promise.resolve({
            ok: false,
            status: 422,
            json: async () => ({ detail: { code: "invalid_geometry", message: "no" } }),
          })
        : load(input, init),
    );
    render(<App />);
    fireEvent.keyDown(await screen.findByLabelText("Shelf annotation canvas"), {
      key: "ArrowRight",
      altKey: true,
    });

    fireEvent.click(screen.getByRole("button", { name: "SKU catalog" }));

    expect(await screen.findByText(/this photo stays open/)).toBeInTheDocument();
  });

  it("lets go of the demo photo, whose edits have nowhere to be saved", async () => {
    window.history.replaceState({}, "", "/?version=66666666-6666-4666-8666-666666666666");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 422, json: async () => ({}) }));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Verify boxes" }));
    const canvas = await screen.findByLabelText("Shelf annotation canvas");
    fireEvent.keyDown(canvas, { key: "c", ctrlKey: true });
    fireEvent.keyDown(canvas, { key: "v", ctrlKey: true });

    fireEvent.click(screen.getByRole("button", { name: "Review QA" }));

    await waitFor(() =>
      expect(screen.queryByLabelText("Shelf annotation canvas")).not.toBeInTheDocument(),
    );
  });

  it.each([
    ["Cmd+click", (tab: HTMLElement) => fireEvent.click(tab, { metaKey: true })],
    ["a middle click", (tab: HTMLElement) => fireEvent(tab, new MouseEvent("auxclick", { bubbles: true, button: 1 }))],
  ])("saves at once when %s opens the photo in a new tab", async (_label, open) => {
    const save = vi.fn(() => new Promise(() => {}));
    await openEditedPhoto(save);
    expect(save).not.toHaveBeenCalled();
    // jsdom would report that it cannot open a page.
    const stop = (event: Event) => event.preventDefault();
    document.addEventListener("click", stop);

    open(screen.getByRole("link", { name: "Assign SKUs" }));

    document.removeEventListener("click", stop);
    expect(save).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/");
  });

  it("does not open another photo while a save is running", async () => {
    const photo = await openEditedPhoto(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole("link", { name: "Next" }));
    const previous = screen.getByRole("link", { name: "Previous" });
    await waitFor(() => expect(previous).toHaveAttribute("aria-disabled", "true"));

    expect(fireEvent.click(previous)).toBe(false);
    expect(window.location.pathname).toBe("/");
    expect(photo.onLogout).not.toHaveBeenCalled();
  });

  it("shows only workspaces allowed for an annotator", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "ok", service: "shelfsight-api" }),
      }),
    );

    render(<App currentUser={{ username: "labeler", role: "annotator" }} />);

    expect(screen.getByRole("button", { name: "Verify boxes" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Assign SKUs" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Propagate" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review QA" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "SKU catalog" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Analytics" })).not.toBeInTheDocument();
  });
});

// Opens a project photo with neighbors and moves its box, so one edit waits to be saved.
async function openEditedPhoto(answer: () => Promise<unknown>) {
  const load = liveImageFetch(PHOTO_ID, "verified", "accepted", {
    previous_id: "33333333-3333-4333-8333-333333333333",
    next_id: NEXT_ID,
    position: 2,
    total: 3,
  });
  let answerSave = answer;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith("/api/annotations/") ? answerSave() : load(input, init),
  );
  const photo = {
    onLogout: vi.fn().mockResolvedValue(undefined),
    answerSaves: (next: () => Promise<unknown>) => {
      answerSave = next;
    },
    saved: load(`/api/images/${PHOTO_ID}/annotations`).then(
      async (response: { json: () => Promise<{ annotations: object[] }> }) => ({
        ok: true,
        status: 200,
        json: async () => ({
          ...(await response.json()).annotations[0],
          revision: 2,
          polygon: null,
        }),
      }),
    ),
  };
  render(
    <App
      imageId={PHOTO_ID}
      datasetId={DATASET_ID}
      datasetVersionId="66666666-6666-4666-8666-666666666666"
      initialWorkspace="verify"
      projectLabel="Pilot project"
      currentUser={{ username: "ana", role: "owner" }}
      onLogout={photo.onLogout}
    />,
  );
  await screen.findByLabelText("Photo position");
  await screen.findByRole("button", { name: "Mark reviewed and next" });
  fireEvent.keyDown(screen.getByLabelText("Shelf annotation canvas"), {
    key: "ArrowRight",
    altKey: true,
  });
  expect(screen.getByRole("button", { name: "Saving changes" })).toBeDisabled();
  return photo;
}

function liveImageFetch(
  imageId: string,
  lifecycleState: string,
  reviewState: string,
  neighbors: Record<string, unknown> | null = null,
) {
  let reviewed = false;
  return vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body });
    if (url === "/api/health") {
      return ok({ status: "ok", service: "shelfsight-api" });
    }
    if (neighbors && url.endsWith(`/images/${imageId}/neighbors`)) {
      return ok(neighbors);
    }
    if (url === `/api/images/${imageId}/reviewed` && init?.method === "POST") {
      reviewed = true;
      return ok({ id: imageId, status: "reviewed" });
    }
    if (url === `/api/images/${imageId}`) {
      return ok({
        id: imageId,
        original_filename: "pilot-shelf.jpg",
        width: 100,
        height: 80,
        status: reviewed ? "reviewed" : "in_progress",
        canonical_url: `/api/images/${imageId}/media/canonical`,
      });
    }
    if (url === `/api/images/${imageId}/annotations`) {
      return ok({
        annotations: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            image_id: imageId,
            revision: 1,
            x: 10,
            y: 10,
            width: 20,
            height: 30,
            class_type: "product",
            lifecycle_state: lifecycleState,
            review_state: reviewState,
            source: "model",
            sku_id: null,
            confidence: 0.8,
            occluded: false,
            truncated: false,
            shelf_row: 0,
          },
        ],
      });
    }
    return Promise.reject(new Error(`unexpected request: ${url}`));
  });
}
