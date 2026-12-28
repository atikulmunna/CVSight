import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEMO_FIXTURE } from "./demoFixture";
import type { useSkuAssignmentCatalog as Hook } from "./useSkuAssignmentCatalog";

const IMAGE_ID = "00000000-0000-4000-8000-000000000020";
const box = { ...DEMO_FIXTURE.annotations[1]!, imageId: IMAGE_ID, imageIndex: 0 };
const images = [{ ...DEMO_FIXTURE.images[0]!, id: IMAGE_ID, x: 5, y: 7 }];
const picker = { enabled: true, picking: true, box, images };

const SKUS = ["Apple Juice", "Bean Soup", "Cola Can", "Date Bar"].map((name, index) => ({
  id: `sku-${index}`,
  name,
  upc: null,
  category: null,
  subcategory: null,
  brand: null,
  variant: null,
  is_unknown: false,
  status: "active",
  merged_into_id: null,
  reference_images: [],
}));

function response(status: number, body: unknown) {
  return { ok: status < 400, status, json: () => Promise.resolve(body) } as Response;
}

// Answers the catalog, and suggestion requests with what the test asks for.
function stubApi(suggest: () => Promise<Response>) {
  const suggestions = vi.fn((_url: string, init: RequestInit) => {
    void init;
    return suggest();
  });
  vi.stubGlobal("fetch", (input: string, init: RequestInit) =>
    input.startsWith("/api/skus")
      ? Promise.resolve(response(200, { skus: SKUS }))
      : new Promise<Response>((resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(new DOMException("", "AbortError")));
          suggestions(input, init).then(resolve, reject);
        }),
  );
  return suggestions;
}

const suggesting = (skuIds: string[], waiting = 0) => () =>
  Promise.resolve(
    response(200, {
      state: "ready",
      suggestions: skuIds.map((sku_id) => ({ sku_id, score: 0.9 })),
      references_waiting: waiting,
    }),
  );

describe("the SKU picker's list", () => {
  let useSkuAssignmentCatalog: typeof Hook;

  // Whether an image model exists is remembered until the page reloads, as this does.
  beforeEach(async () => {
    vi.resetModules();
    ({ useSkuAssignmentCatalog } = await import("./useSkuAssignmentCatalog"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // The catalog loads first, then the picker asks once the box has settled.
  const settle = async () => {
    await act(() => vi.advanceTimersByTimeAsync(300));
    await act(() => vi.advanceTimersByTimeAsync(300));
  };
  const names = (result: { current: ReturnType<typeof Hook> }) =>
    result.current.candidates.map((sku) => sku.name);

  it("puts suggested SKUs first and the rest of the catalog after them", async () => {
    const asked = stubApi(suggesting(["sku-2", "sku-1", "sku-missing"]));
    const { result } = renderHook(() => useSkuAssignmentCatalog(picker));

    await waitFor(() => expect(result.current.suggestedCount).toBe(2));

    expect(names(result)).toEqual(["Cola Can", "Bean Soup", "Apple Juice", "Date Bar"]);
    const [url, init] = asked.mock.calls[0]!;
    expect(url).toBe(`/api/images/${IMAGE_ID}/sku-suggestions`);
    expect(JSON.parse(init.body as string)).toEqual({
      x: box.x - 5,
      y: box.y - 7,
      width: box.width,
      height: box.height,
    });
  });

  it("lists nothing to pick while it waits, so no key lands on a moving list", async () => {
    let answer: (value: Response) => void = () => undefined;
    const asked = stubApi(() => new Promise((resolve) => (answer = resolve)));
    const { result } = renderHook(() => useSkuAssignmentCatalog(picker));

    await waitFor(() => expect(asked).toHaveBeenCalled());
    expect(result.current.suggestions.status).toBe("waiting");
    expect(names(result)).toEqual([]);

    // A search does not wait for suggestions, and never mixes them in.
    act(() => result.current.setQuery("apple"));
    expect(names(result)).toEqual(["Apple Juice"]);

    await act(async () => answer(await suggesting(["sku-2"])()));
    expect(names(result)).toEqual(["Apple Juice"]);
    expect(result.current.suggestedCount).toBe(0);
    act(() => result.current.setQuery(""));
    expect(names(result)[0]).toBe("Cola Can");
  });

  it("stays the plain catalog without an image model, and asks only once", async () => {
    const asked = stubApi(() =>
      Promise.resolve(response(200, { state: "off", suggestions: [], references_waiting: 0 })),
    );
    const first = renderHook(() => useSkuAssignmentCatalog(picker));
    await waitFor(() => expect(first.result.current.suggestions.status).toBe("off"));
    await waitFor(() => expect(names(first.result)).toEqual(SKUS.map((sku) => sku.name)));
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
    first.unmount();

    // The next photo.
    const second = renderHook(() => useSkuAssignmentCatalog(picker));
    await waitFor(() => expect(second.result.current.source).toBe("live"));
    expect(second.result.current.suggestions.status).toBe("off");
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("falls back to the catalog when suggestions fail, and tries again later", async () => {
    vi.useFakeTimers();
    let working = false;
    const asked = stubApi(() =>
      working
        ? suggesting(["sku-3"])()
        : Promise.resolve(response(503, { detail: { code: "image_model_unavailable" } })),
    );
    const first = renderHook((props) => useSkuAssignmentCatalog(props), { initialProps: picker });
    await settle();
    expect(first.result.current.suggestions.status).toBe("failed");
    expect(names(first.result)).toHaveLength(4);
    first.unmount();

    // The next photo does not wait for the broken service again.
    working = true;
    const second = renderHook((props) => useSkuAssignmentCatalog(props), { initialProps: picker });
    await settle();
    expect(second.result.current.suggestions.status).toBe("failed");
    expect(asked).toHaveBeenCalledTimes(1);

    // A list someone may be reading stays as it is. The next box asks again.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(names(second.result)[0]).toBe("Apple Juice");
    second.rerender({ ...picker, box: { ...box, id: "other-box" } });
    await settle();
    expect(names(second.result)[0]).toBe("Date Bar");
  });

  it("does not wait forever for an API that never answers", async () => {
    const limit = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const asked = stubApi(() => new Promise(() => undefined));
    const { result } = renderHook(() => useSkuAssignmentCatalog(picker));
    await waitFor(() => expect(asked).toHaveBeenCalled());

    act(() => limit.abort());

    await waitFor(() => expect(result.current.suggestions.status).toBe("failed"));
    expect(names(result)).toHaveLength(4);
  });

  it("never shows a late answer for another box or an older shape", async () => {
    vi.useFakeTimers();
    const answers: Array<(value: Response) => void> = [];
    stubApi(() => new Promise((resolve) => answers.push(resolve)));
    const { result, rerender } = renderHook((props) => useSkuAssignmentCatalog(props), {
      initialProps: picker,
    });
    const answer = async (index: number, skuId: string) =>
      act(async () => answers[index]!(await suggesting([skuId])()));
    await settle();

    rerender({ ...picker, box: { ...box, id: "other-box" } });
    await settle();
    await answer(0, "sku-1");
    expect(result.current.suggestions.status).toBe("waiting");
    await answer(1, "sku-2");
    expect(names(result)[0]).toBe("Cola Can");

    // The same box, resized: its old suggestions go before the new ones come.
    rerender({ ...picker, box: { ...box, id: "other-box", width: box.width + 9 } });
    expect(names(result)).toEqual([]);
    await settle();
    rerender({ ...picker, box: { ...box, id: "other-box", width: box.width + 18 } });
    await settle();
    await answer(2, "sku-1");
    expect(result.current.suggestions.status).toBe("waiting");
    await answer(3, "sku-3");
    expect(names(result)[0]).toBe("Date Bar");
  });

  it("says the catalog is loading when the picker first opens", () => {
    vi.stubGlobal("fetch", () => new Promise(() => undefined));
    const { result, rerender } = renderHook((props) => useSkuAssignmentCatalog(props), {
      initialProps: { ...picker, enabled: false, picking: false },
    });

    rerender(picker);

    expect(result.current.source).toBe("loading");
  });

  it("never offers the demo catalog for a photo on the server", async () => {
    let load: (value: Response | Error) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise((resolve, reject) => {
          load = (value) => (value instanceof Error ? reject(value) : resolve(value));
        }),
    );
    const { result } = renderHook(() => useSkuAssignmentCatalog(picker));
    expect(result.current.source).toBe("loading");
    expect(names(result)).toEqual([]);
    expect(result.current.unknownSku).toBeNull();

    await act(async () => load(new TypeError("offline")));
    expect(result.current.source).toBe("failed");
    expect(names(result)).toEqual([]);
    expect(result.current.unknownSku).toBeNull();
  });

  it("asks for the box that is open, once its shape has settled", async () => {
    vi.useFakeTimers();
    const asked = stubApi(suggesting(["sku-0"], 3));
    const { result, rerender } = renderHook((props) => useSkuAssignmentCatalog(props), {
      initialProps: { ...picker, picking: false },
    });
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(asked).not.toHaveBeenCalled();

    for (const x of [20, 21, 22]) {
      rerender({ ...picker, box: { ...box, x } });
      await act(() => vi.advanceTimersByTimeAsync(50));
    }
    await act(() => vi.advanceTimersByTimeAsync(300));

    expect(asked).toHaveBeenCalledTimes(1);
    expect(JSON.parse(asked.mock.calls[0]![1].body as string)).toMatchObject({ x: 17 });
    expect(result.current.suggestions).toMatchObject({ status: "ready", referencesWaiting: 3 });
  });
});
