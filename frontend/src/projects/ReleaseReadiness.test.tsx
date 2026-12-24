import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ReleaseReadiness } from "./ReleaseReadiness";
import { readinessResponse } from "./readinessFixture";

const VERSION_ID = "22222222-2222-4222-8222-222222222222";

afterEach(() => vi.unstubAllGlobals());

function show(body: unknown, previousNumber: number | null = 1) {
  const fetcher = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal("fetch", fetcher);
  render(<ReleaseReadiness versionId={VERSION_ID} previousNumber={previousNumber} />);
  return fetcher;
}

function fact(label: string) {
  return screen.getByText(label).parentElement;
}

describe("release readiness", () => {
  it("shows finished photos, boxes, scarce SKUs and products without a SKU", async () => {
    show(readinessResponse(VERSION_ID));

    expect(await screen.findByText("6 of 10")).toBeInTheDocument();
    expect(fact("Accepted boxes")).toHaveTextContent("130");
    expect(fact("SKUs under 20 boxes")).toHaveTextContent("1 of 2");
    expect(fact("Products without an active SKU")).toHaveTextContent("7");
    expect(fact("Train")).toHaveTextContent("4 photos · 90 boxes");
    expect(fact("Test")).toHaveTextContent("1 photo · 1 box");
    expect(screen.queryByText(/Nothing would go to/)).not.toBeInTheDocument();
  });

  it("lists the boxes per SKU beside those of the release before", async () => {
    show(readinessResponse(VERSION_ID));

    fireEvent.click(await screen.findByText("Boxes per SKU"));
    // Long lists scroll, which needs focus to work from the keyboard.
    expect(screen.getByRole("region", { name: "Boxes per SKU" })).toHaveAttribute("tabindex", "0");
    const table = screen.getByRole("table");
    expect(within(table).getByRole("rowheader", { name: "Cola" })).toBeInTheDocument();
    const rows = within(table).getAllByRole("row");
    expect(rows.map((row) => row.textContent)).toEqual([
      "SKUBoxesVersion 1",
      "Cola ZeroFew examples35",
      "Cola1200",
    ]);
  });

  it("says what changed since the release before", async () => {
    show(readinessResponse(VERSION_ID));

    expect(
      await screen.findByText(
        "Since version 1: 2 photos added, 1 of its photos is not finished, boxes from 128 to 130.",
      ),
    ).toBeInTheDocument();
  });

  it("says when nothing changed since the release before", async () => {
    const previous = { boxes: 130, added_images: 0, removed_images: 0 };
    show({ ...readinessResponse(VERSION_ID), previous });

    expect(
      await screen.findByText("Since version 1: no change in photos or box count."),
    ).toBeInTheDocument();
  });

  it("warns about an empty split", async () => {
    show({
      ...readinessResponse(VERSION_ID),
      splits: [
        { name: "train", images: 6, boxes: 130 },
        { name: "valid", images: 0, boxes: 0 },
        { name: "test", images: 0, boxes: 0 },
      ],
    });

    const warning = await screen.findByText(/Nothing would go to valid and test\./);
    expect(warning).toHaveTextContent("an import already set the split");
  });

  it("leaves out SKUs, splits and changes that a first empty version does not have", async () => {
    show(
      {
        dataset_version_id: VERSION_ID,
        images: { total: 3, finished: 0 },
        boxes: 0,
        products_without_sku: 0,
        min_sku_boxes: 20,
        sku_count: 0,
        scarce_sku_count: 0,
        skus: [],
        splits: ["train", "valid", "test"].map((name) => ({ name, images: 0, boxes: 0 })),
        previous: null,
      },
      null,
    );

    expect(await screen.findByText("0 of 3")).toBeInTheDocument();
    expect(screen.queryByText(/SKU/)).not.toBeInTheDocument();
    expect(screen.queryByText("Train")).not.toBeInTheDocument();
    expect(screen.queryByText(/Since version/)).not.toBeInTheDocument();
  });

  it("tells when only the SKUs with the fewest boxes are listed", async () => {
    show({ ...readinessResponse(VERSION_ID), sku_count: 900 });

    expect(
      await screen.findByText("Showing the 2 SKUs with the fewest boxes, out of 900."),
    ).toBeInTheDocument();
  });

  it("offers another try when it cannot be loaded", async () => {
    const fetcher = show(null);

    expect(await screen.findByText("Release readiness could not be loaded.")).toBeInTheDocument();
    fetcher.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => readinessResponse(VERSION_ID),
    });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("6 of 10")).toBeInTheDocument();
  });
});
