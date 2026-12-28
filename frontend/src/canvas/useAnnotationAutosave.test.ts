import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEMO_FIXTURE } from "./demoFixture";
import { acceptBox, assignSku, rejectBox } from "./editing";
import type { AnnotationBox } from "./model";
import { useAnnotationAutosave } from "./useAnnotationAutosave";

const IMAGE_ID = "00000000-0000-4000-8000-000000000001";
const ACTIVE_SKU = "00000000-0000-4000-8000-0000000000a1";
const MERGED_SKU = "00000000-0000-4000-8000-0000000000a2";
const NEW_BOX = "00000000-0000-4000-8000-0000000000b1";
const COLLEAGUE_SKU = "00000000-0000-4000-8000-0000000000a3";

let server: ReturnType<typeof fakeServer>;

beforeEach(() => {
  server = fakeServer();
  vi.stubGlobal("fetch", server.fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("useAnnotationAutosave", () => {
  it("gives a draft back only to the account that made it", async () => {
    const ana = openPhoto("ana");
    act(() => moveTo(ana.result.current, "box-1", 40));
    ana.unmount();

    const ben = openPhoto("ben");
    await act(() => ben.result.current.flush());
    expect(ben.result.current.message).toBe("All changes saved");
    expect(boxOf(ben.result.current, "box-1").x).not.toBe(40);
    expect(server.requests).toEqual([]);
    act(() => moveTo(ben.result.current, "box-2", 60));
    await act(() => ben.result.current.flush());

    const anaAgain = openPhoto("ana");
    expect(anaAgain.result.current.message).toBe("Recovered local work");
    await act(() => anaAgain.result.current.flush());
    expect(server.box("box-1").x).toBe(40);
    expect(server.box("box-2").x).toBe(60);
  });

  it("holds an edit back while somebody else is signed in on this browser", async () => {
    const { result } = openPhoto("ana");
    act(() => moveTo(result.current, "box-1", 40));
    server.signedIn = "ben";
    await act(() => result.current.flush());

    expect(result.current.status).toBe("signed out");
    expect(server.box("box-1").x).not.toBe(40);

    server.signedIn = "ana";
    await act(() => result.current.flush());
    expect(result.current.status).toBe("saved");
    expect(server.box("box-1").x).toBe(40);
  });

  it("makes room for a draft by dropping those with nothing left to save", async () => {
    const saved = JSON.stringify({ version: 1, annotations: ["x".repeat(4_000)], pending: [] });
    const unsaved = JSON.stringify({ version: 1, annotations: [], pending: [{ id: "a" }] });
    localStorage.setItem("shelfsight:annotation-draft:ana:other-photo", saved);
    localStorage.setItem("shelfsight:annotation-draft:ben:other-photo", unsaved);
    localStorage.setItem("shelfsight:sku-favorites", "[]");
    limitStorage(4_300);

    const { result, unmount } = openPhoto("ana");
    act(() => moveTo(result.current, "box-1", 40));
    unmount();

    expect(openPhoto("ana").result.current.message).toBe("Recovered local work");
    expect(localStorage.getItem("shelfsight:annotation-draft:ana:other-photo")).toBeNull();
    expect(localStorage.getItem("shelfsight:annotation-draft:ben:other-photo")).toBe(unsaved);
    expect(localStorage.getItem("shelfsight:sku-favorites")).toBe("[]");
  });

  it("recovers a draft from before drafts had an account, once", async () => {
    const before = openPhoto();
    act(() => moveTo(before.result.current, "box-1", 40));
    before.unmount();

    const ana = openPhoto("ana");
    expect(ana.result.current.message).toBe("Recovered local work");
    act(() => moveTo(ana.result.current, "box-2", 60));
    ana.unmount();

    expect(openPhoto("ben").result.current.message).toBe("All changes saved");
    expect(boxOf(openPhoto("ana").result.current, "box-1").x).toBe(40);
  });

  it("sets a refused box aside and keeps saving the others", async () => {
    const { result } = openPhoto();

    act(() => name(result.current, "box-1", MERGED_SKU));
    act(() => moveTo(result.current, "box-2", 40));
    await act(() => result.current.flush());

    expect(server.box("box-2").x).toBe(40);
    expect(result.current.status).toBe("refused");
    expect(result.current.message).toBe("1 change was refused. Everything else is saved.");
    expect(result.current.refused).toEqual([
      {
        box: expect.objectContaining({ id: "box-1", skuId: MERGED_SKU }),
        reason: "This SKU cannot be used here. Pick another one.",
      },
    ]);
    // The refused edit is sent once, not over and over.
    expect(server.requests).toHaveLength(2);
  });

  it("saves the newest choice when an earlier one waiting with it is refused", async () => {
    const { result } = openPhoto();
    act(() => name(result.current, "box-1", MERGED_SKU));
    act(() => name(result.current, "box-1", ACTIVE_SKU));
    act(() => name(result.current, "box-2", MERGED_SKU));
    act(() => void result.current.undo());
    await act(() => result.current.flush());

    expect(result.current.status).toBe("saved");
    expect(result.current.refused).toEqual([]);
    expect(server.box("box-1").sku_id).toBe(ACTIVE_SKU);
    expect(server.box("box-2").sku_id).toBeNull();
  });

  it("saves a refused box once it is corrected", async () => {
    const { result } = openPhoto();
    act(() => name(result.current, "box-1", MERGED_SKU));
    await act(() => result.current.flush());

    act(() => name(result.current, "box-1", ACTIVE_SKU));
    await act(() => result.current.flush());

    expect(result.current.status).toBe("saved");
    expect(result.current.refused).toEqual([]);
    // Only a SKU saved through the assign route can seed propagation.
    expect(server.requests.at(-1)).toBe("POST /api/annotations/box-1/assign-sku");
    expect(server.box("box-1").sku_id).toBe(ACTIVE_SKU);
  });

  it("deletes a refused box without sending the refused edit again", async () => {
    const { result } = openPhoto();
    act(() => name(result.current, "box-1", MERGED_SKU));
    await act(() => result.current.flush());

    act(() => result.current.edit("box-1", "reject", rejectBox));
    await act(() => result.current.flush());

    expect(result.current.status).toBe("saved");
    expect(server.box("box-1").lifecycle_state).toBe("rejected");
  });

  it("returns a discarded box to its last saved state", async () => {
    const { result } = openPhoto();
    act(() => moveTo(result.current, "box-1", 30));
    await act(() => result.current.flush());
    act(() => name(result.current, "box-1", MERGED_SKU));
    await act(() => result.current.flush());

    act(() => result.current.discardRefused("box-1"));

    expect(boxOf(result.current, "box-1")).toMatchObject({
      x: 30,
      revision: 2,
      skuId: null,
      sku: "Unknown SKU",
    });
    expect(result.current.status).toBe("saved");
    expect(result.current.refused).toEqual([]);
  });

  it.each([
    ["another SKU", COLLEAGUE_SKU, "Fanta 250 ml"],
    ["no SKU", null, "Unknown SKU"],
  ])("shows the server's name for %s after a conflict", async (_label, skuId, skuName) => {
    const { result } = openPhoto();
    act(() => name(result.current, "box-1", ACTIVE_SKU));
    server.changeElsewhere("box-1", { sku_id: skuId });
    await act(() => result.current.flush());
    expect(result.current.status).toBe("conflict");

    act(() => result.current.useServerVersion());
    expect(boxOf(result.current, "box-1")).toMatchObject({ skuId, sku: skuName });

    // The saved copy has the name too, so a later refused edit goes back to it.
    act(() => name(result.current, "box-1", MERGED_SKU));
    await act(() => result.current.flush());
    act(() => result.current.discardRefused("box-1"));
    expect(boxOf(result.current, "box-1")).toMatchObject({ skuId, sku: skuName });
  });

  it("keeps every edit of a box when the local version wins a conflict", async () => {
    const { result } = openPhoto();
    act(() => {
      name(result.current, "box-1", ACTIVE_SKU);
      moveTo(result.current, "box-1", 40);
    });
    server.changeElsewhere("box-1", { y: 25 });
    await act(() => result.current.flush());
    expect(result.current.status).toBe("conflict");
    // The panel does not lock the canvas.
    act(() => moveTo(result.current, "box-1", 77));
    expect(result.current.status).toBe("conflict");

    act(() => result.current.keepLocalVersion());
    await act(() => result.current.flush());

    expect(result.current.status).toBe("saved");
    expect(server.box("box-1")).toMatchObject({ x: 77, y: 10, sku_id: ACTIVE_SKU });
    expect(boxOf(result.current, "box-1")).toMatchObject({ x: 77, y: 10, skuId: ACTIVE_SKU });
  });

  it("saves a new box once when the first answer is lost", async () => {
    const { result } = openPhoto();
    act(() => result.current.add(newBox({ id: NEW_BOX })));
    server.loseNextAnswer = true;
    await act(() => result.current.flush());
    expect(result.current.status).toBe("offline");

    await act(() => result.current.flush());

    expect(result.current.status).toBe("saved");
    expect(server.boxIds()).toEqual(["box-1", "box-2", NEW_BOX]);
  });

  it("does not overwrite what a colleague did to a new box whose answer was lost", async () => {
    const { result } = openPhoto();
    act(() => result.current.add(newBox({ id: NEW_BOX })));
    server.loseNextAnswer = true;
    await act(() => result.current.flush());
    server.changeElsewhere(NEW_BOX, { y: 25, sku_id: COLLEAGUE_SKU });
    act(() => moveTo(result.current, NEW_BOX, 60));

    await act(() => result.current.flush());

    expect(result.current.status).toBe("conflict");
    expect(server.box(NEW_BOX)).toMatchObject({ x: 10, y: 25, sku_id: COLLEAGUE_SKU });
    act(() => result.current.useServerVersion());
    expect(boxOf(result.current, NEW_BOX)).toMatchObject({ y: 25, sku: "Fanta 250 ml" });
    expect(result.current.status).toBe("saved");
  });

  it.each<[string, Partial<AnnotationBox>, (autosave: Autosave) => void, Partial<ServerBox>]>([
    [
      "named",
      {},
      (autosave) => {
        autosave.edit(NEW_BOX, "accept", acceptBox);
        name(autosave, NEW_BOX, ACTIVE_SKU);
      },
      { review_state: "accepted", sku_id: ACTIVE_SKU },
    ],
    [
      "named and deleted",
      {},
      (autosave) => {
        autosave.edit(NEW_BOX, "accept", acceptBox);
        name(autosave, NEW_BOX, ACTIVE_SKU);
        autosave.edit(NEW_BOX, "reject", rejectBox);
      },
      { lifecycle_state: "rejected" },
    ],
    [
      "copied with its SKU and accepted",
      { skuId: ACTIVE_SKU, sku: "Cola" },
      (autosave) => autosave.edit(NEW_BOX, "accept", acceptBox),
      { review_state: "accepted", sku_id: ACTIVE_SKU },
    ],
    ["moved", {}, (autosave) => moveTo(autosave, NEW_BOX, 77), { x: 77 }],
  ])("saves a new box that was %s before a reload lost its answer", async (_, drawn, change, saved) => {
    const first = openPhoto();
    act(() => first.result.current.add(newBox({ id: NEW_BOX, ...drawn })));
    server.loseNextAnswer = true;
    await act(() => first.result.current.flush());
    act(() => change(first.result.current));
    first.unmount();

    const { result } = openPhoto();
    await act(() => result.current.flush());

    expect(result.current.conflict).toBeNull();
    expect(result.current.status).toBe("saved");
    expect(server.boxIds()).toHaveLength(3);
    expect(server.box(NEW_BOX)).toMatchObject(saved);
  });

  it("settles quietly when two tabs saved the same new box", async () => {
    const first = openPhoto().result;
    act(() => {
      first.current.add(newBox({ id: NEW_BOX, confidence: null, shelfRow: null }));
      first.current.edit(NEW_BOX, "accept", acceptBox);
      name(first.current, NEW_BOX, ACTIVE_SKU);
    });
    const second = openPhoto().result;
    await act(() => first.current.flush());

    await act(() => second.current.flush());

    expect(second.current.status).toBe("saved");
    expect(server.box(NEW_BOX).revision).toBe(3);
    expect(server.boxIds()).toHaveLength(3);
  });

  it("asks which version to keep when a new box changed after its answer was lost", async () => {
    const { result } = openPhoto();
    act(() => result.current.add(newBox({ id: NEW_BOX, x: 5 })));
    server.loseNextAnswer = true;
    await act(() => result.current.flush());
    // Another tab corrected the box before it sent it for the first time.
    const draft = JSON.parse(localStorage.getItem(localStorage.key(0)!)!);
    draft.annotations.at(-1).x = 60;
    draft.pending[0].box.x = 60;
    localStorage.setItem(localStorage.key(0)!, JSON.stringify(draft));
    const second = openPhoto().result;

    await act(() => second.current.flush());
    expect(second.current.status).toBe("conflict");
    act(() => second.current.keepLocalVersion());
    await act(() => second.current.flush());

    expect(second.current.status).toBe("saved");
    expect(server.box(NEW_BOX).x).toBe(60);
    expect(server.boxIds()).toHaveLength(3);
  });

  it("saves a corrected new box with the decisions made on it", async () => {
    const { result } = openPhoto();
    act(() => {
      result.current.add(newBox({ x: 5_000 }));
      result.current.edit("new", "accept", acceptBox);
      name(result.current, "new", ACTIVE_SKU);
    });
    await act(() => result.current.flush());
    expect(result.current.refused).toHaveLength(1);

    act(() => moveTo(result.current, "new", 50));
    await act(() => result.current.flush());

    expect(result.current.status).toBe("saved");
    expect(server.box("created-1")).toMatchObject({
      x: 50,
      lifecycle_state: "verified",
      review_state: "accepted",
      sku_id: ACTIVE_SKU,
    });
    expect(server.requests.at(-1)).toBe("POST /api/annotations/created-1/assign-sku");
  });

  it("keeps the saved part of a new box when only its SKU is refused", async () => {
    const { result } = openPhoto();
    act(() => {
      result.current.add(newBox({}));
      result.current.edit("new", "accept", acceptBox);
      name(result.current, "new", MERGED_SKU);
    });
    await act(() => result.current.flush());
    expect(result.current.refused).toHaveLength(1);
    expect(server.requests).toHaveLength(3);

    act(() => result.current.discardRefused("new"));

    expect(boxOf(result.current, "new")).toMatchObject({
      serverId: "created-1",
      lifecycleState: "verified",
      skuId: null,
      sku: "Unknown SKU",
    });
  });

  it("removes a discarded box that was never saved", async () => {
    const { result } = openPhoto();
    act(() => result.current.add(newBox({ x: 5_000 })));
    await act(() => result.current.flush());
    expect(result.current.refused[0]?.reason).toBe("The box does not fit inside the photo.");

    act(() => result.current.discardRefused("new"));

    expect(result.current.annotations.map((box) => box.id)).toEqual(["box-1", "box-2"]);
    expect(result.current.status).toBe("saved");
  });

  it("sends a new box again when its deletion is undone", async () => {
    const { result } = openPhoto();
    act(() => result.current.add(newBox({ x: 5_000 })));
    await act(() => result.current.flush());

    act(() => result.current.edit("new", "reject", rejectBox));
    expect(result.current.status).toBe("saved");
    server.photoWidth = 10_000;
    act(() => void result.current.undo());
    await act(() => result.current.flush());

    expect(result.current.status).toBe("saved");
    expect(boxOf(result.current, "new").serverId).toBe("created-1");
  });

  it("tries a refused change again on request", async () => {
    const { result } = openPhoto();
    act(() => name(result.current, "box-1", MERGED_SKU));
    await act(() => result.current.flush());

    await act(async () => result.current.retryRefused("box-1"));
    expect(result.current.status).toBe("refused");

    server.activeSkus.add(MERGED_SKU);
    await act(async () => result.current.retryRefused("box-1"));
    expect(result.current.status).toBe("saved");
    expect(server.requests.at(-1)).toBe("POST /api/annotations/box-1/assign-sku");
    expect(server.box("box-1").sku_id).toBe(MERGED_SKU);
  });

  it("clears a refusal when the refused change is undone", async () => {
    const { result } = openPhoto();
    act(() => name(result.current, "box-1", MERGED_SKU));
    await act(() => result.current.flush());

    act(() => void result.current.undo());

    expect(result.current.refused).toEqual([]);
    expect(result.current.status).toBe("saved");
    expect(boxOf(result.current, "box-1").skuId).toBeNull();
  });

  it.each([
    [500, "error", "The server could not save. Your changes are kept on this device."],
    [
      401,
      "signed out",
      "Your session has ended. Reload the page and sign in. Your changes are kept on this device.",
    ],
  ])("keeps every edit after a %i and saves them later", async (failure, status, message) => {
    const { result } = openPhoto();
    act(() => moveTo(result.current, "box-1", 30));
    act(() => moveTo(result.current, "box-2", 40));
    server.failure = failure;
    await act(() => result.current.flush());

    expect(result.current.status).toBe(status);
    expect(result.current.message).toBe(message);
    expect(result.current.refused).toEqual([]);

    server.failure = null;
    await act(() => result.current.flush());
    expect(result.current.status).toBe("saved");
    expect([server.box("box-1").x, server.box("box-2").x]).toEqual([30, 40]);
  });

  it("tells whether every edit reached the server", async () => {
    const { result } = openPhoto();
    const flush = async () => {
      let saved: boolean | undefined;
      await act(async () => {
        saved = await result.current.flush();
      });
      return saved;
    };
    expect(await flush()).toBe(true);

    act(() => moveTo(result.current, "box-1", 30));
    server.failure = 500;
    expect(await flush()).toBe(false);
    server.failure = null;
    expect(await flush()).toBe(true);

    act(() => name(result.current, "box-1", MERGED_SKU));
    expect(await flush()).toBe(false);
  });

  it("waits for a save that is already running", async () => {
    const { result } = openPhoto();
    const release = server.hold();
    act(() => moveTo(result.current, "box-1", 30));
    act(() => void result.current.flush());
    act(() => moveTo(result.current, "box-2", 40));

    let saved: boolean | undefined;
    const waiting = act(async () => {
      saved = await result.current.flush();
    });
    expect(saved).toBeUndefined();
    release();
    await waiting;

    expect(saved).toBe(true);
    expect(server.requests).toHaveLength(2);
    expect([server.box("box-1").x, server.box("box-2").x]).toEqual([30, 40]);
  });

  it("warns before the page closes while edits are unsaved", async () => {
    const { result, unmount } = openPhoto();
    const warns = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(warns()).toBe(false);

    act(() => moveTo(result.current, "box-1", 30));
    expect(warns()).toBe(true);
    // Reloading is how the user signs in again, and the draft survives it.
    server.failure = 401;
    await act(() => result.current.flush());
    expect(warns()).toBe(false);
    server.failure = 500;
    await act(() => result.current.flush());
    expect(warns()).toBe(true);

    server.failure = null;
    await act(() => result.current.flush());
    expect(warns()).toBe(false);
    act(() => moveTo(result.current, "box-1", 35));
    unmount();
    expect(warns()).toBe(false);
  });

  it("tries refused changes again after a reload without blocking other edits", async () => {
    const first = openPhoto();
    act(() => name(first.result.current, "box-1", MERGED_SKU));
    await act(() => first.result.current.flush());
    act(() => moveTo(first.result.current, "box-2", 40));
    first.unmount();

    const { result } = openPhoto();
    expect(boxOf(result.current, "box-1").skuId).toBe(MERGED_SKU);
    await act(() => result.current.flush());

    expect(server.box("box-2").x).toBe(40);
    expect(result.current.refused.map((item) => item.box.id)).toEqual(["box-1"]);
  });

  it("keeps the saved SKU name when a reloaded assignment is refused", async () => {
    server.box("box-1").lifecycle_state = "proposed";
    server.box("box-1").review_state = "unreviewed";
    const first = openPhoto();
    act(() => first.result.current.edit("box-1", "accept", acceptBox));
    act(() => name(first.result.current, "box-1", MERGED_SKU));
    first.unmount();

    const { result } = openPhoto();
    await act(() => result.current.flush());
    act(() => result.current.discardRefused("box-1"));

    expect(boxOf(result.current, "box-1")).toMatchObject({
      lifecycleState: "verified",
      skuId: null,
      sku: "Unknown SKU",
    });
  });
});

type Autosave = ReturnType<typeof useAnnotationAutosave>;

// Like a browser whose storage for this site is full after so many characters.
function limitStorage(characters: number) {
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key: string,
    value: string,
  ) {
    const others = Object.keys(this).filter((name) => name !== key);
    const used = others.reduce((sum, name) => sum + this.getItem(name)!.length, 0);
    if (used + value.length > characters) {
      throw new DOMException("full", "QuotaExceededError");
    }
    setItem.call(this, key, value);
  });
}

function openPhoto(username?: string) {
  const fixture = {
    ...DEMO_FIXTURE,
    annotations: ["box-1", "box-2"].map((id) => localCopy(server.box(id))),
  };
  const hook = renderHook(() => useAnnotationAutosave(fixture, username));
  act(() => hook.result.current.setMode("manual"));
  return hook;
}

function boxOf(autosave: Autosave, id: string): AnnotationBox {
  return autosave.annotations.find((box) => box.id === id)!;
}

function name(autosave: Autosave, id: string, skuId: string) {
  autosave.edit(id, "assign", (box) => assignSku(box, skuId, `Name of ${skuId}`));
}

function moveTo(autosave: Autosave, id: string, x: number) {
  autosave.edit(id, "update", (box) => ({ ...box, x }));
}

function newBox(values: Partial<AnnotationBox>): AnnotationBox {
  return {
    ...localCopy(savedBox("new")),
    serverId: null,
    revision: null,
    state: "unverified",
    lifecycleState: "proposed",
    reviewState: "unreviewed",
    ...values,
  };
}

function localCopy(saved: ServerBox): AnnotationBox {
  return {
    ...DEMO_FIXTURE.annotations[1]!,
    id: saved.id,
    serverId: saved.id,
    imageId: saved.image_id,
    revision: saved.revision,
    x: saved.x,
    y: saved.y,
    width: saved.width,
    height: saved.height,
    lifecycleState: saved.lifecycle_state,
    reviewState: saved.review_state,
    sku: "Unknown SKU",
    skuId: saved.sku_id,
  };
}

type ServerBox = ReturnType<typeof savedBox>;

function savedBox(id: string) {
  return {
    id,
    image_id: IMAGE_ID,
    revision: 1,
    x: 10,
    y: 10,
    width: 20,
    height: 30,
    polygon: null,
    class_type: "product",
    sku_id: null as string | null,
    lifecycle_state: "verified" as "proposed" | "verified" | "rejected",
    review_state: "accepted" as "unreviewed" | "accepted",
    source: "human",
    confidence: null,
    occluded: false,
    truncated: false,
    shelf_row: null,
  };
}

// Applies the rules of the annotation API that decide whether an edit is refused. It does
// not keep confidence or shelf row, so its copy of a new box never quite matches the canvas
// and a refused edit that was retried without end would hang these tests.
function fakeServer() {
  const boxes = new Map(["box-1", "box-2"].map((id) => [id, savedBox(id)]));
  const creations = new Map<string, string>();
  let held = Promise.resolve();
  const state = {
    failure: null as number | null,
    // Whoever the browser's session belongs to by now.
    signedIn: null as string | null,
    // Makes every answer wait until the returned function is called.
    hold: () => {
      let release = () => {};
      held = new Promise((resolve) => {
        release = resolve;
      });
      return release;
    },
    // The change is saved, but the connection drops before the browser hears of it.
    loseNextAnswer: false,
    photoWidth: 1_000,
    activeSkus: new Set([ACTIVE_SKU]),
    requests: [] as string[],
    box: (id: string) => boxes.get(id)!,
    boxIds: () => [...boxes.keys()],
    changeElsewhere: (id: string, values: Partial<ServerBox>) => {
      const current = boxes.get(id)!;
      boxes.set(id, { ...current, ...values, revision: current.revision + 1 });
    },
    fetch: vi.fn(async (url: string, init?: RequestInit) => {
      state.requests.push(`${init?.method ?? "GET"} ${url}`);
      await held;
      if (state.failure !== null) {
        return reply(state.failure, null);
      }
      const account = new Headers(init?.headers).get("X-ShelfSight-Account");
      if (state.signedIn && account && account !== state.signedIn) {
        return reply(401, null);
      }
      const answer = init?.body ? save(url, JSON.parse(String(init.body))) : read(url);
      if (state.loseNextAnswer) {
        state.loseNextAnswer = false;
        throw new TypeError("connection lost");
      }
      return answer;
    }),
  };

  function read(url: string) {
    return url === `/api/skus/${COLLEAGUE_SKU}`
      ? reply(200, { id: COLLEAGUE_SKU, name: "Fanta 250 ml" })
      : reply(200, boxes.get(url.split("/").at(-1)!));
  }

  function save(url: string, body: Record<string, unknown>) {
    const [, , kind, id, action] = url.split("/");
    if (kind === "images") {
      const newId = String(body.id ?? `created-${boxes.size - 1}`);
      const request = JSON.stringify(body);
      if (boxes.has(newId)) {
        return creations.get(newId) === request
          ? reply(201, boxes.get(newId))
          : refusal(409, "stale_revision");
      }
      creations.set(newId, request);
      const created = { ...savedBox(newId), ...fields(body) };
      return write({ ...created, lifecycle_state: "proposed" }, body);
    }
    const current = boxes.get(id!)!;
    if (body.expected_revision !== current.revision) {
      return refusal(409, "stale_revision");
    }
    const next = { ...current, revision: current.revision + 1 };
    if (action === "accept") {
      return write({ ...next, lifecycle_state: "verified", review_state: "accepted" }, body);
    }
    if (action === "reject") {
      return write({ ...next, lifecycle_state: "rejected" }, body);
    }
    return write({ ...next, ...(action ? { sku_id: String(body.sku_id) } : fields(body)) }, body);
  }

  function write(next: ServerBox, body: Record<string, unknown>) {
    if (typeof body.sku_id === "string" && !state.activeSkus.has(body.sku_id)) {
      return refusal(422, "invalid_sku");
    }
    if (next.x + next.width > state.photoWidth) {
      return refusal(422, "invalid_geometry");
    }
    boxes.set(next.id, next);
    return reply(200, next);
  }

  return state;
}

function fields(body: Record<string, unknown>): Partial<ServerBox> {
  const { x, y, width, height, sku_id, review_state } = body as Partial<ServerBox>;
  return { x, y, width, height, sku_id, review_state };
}

function refusal(status: number, code: string) {
  return reply(status, { detail: { code, message: "refused" } });
}

function reply(status: number, body: unknown) {
  return { ok: status < 300, status, json: () => Promise.resolve(body) };
}
