import { describe, expect, it, vi } from "vitest";

import {
  approveReviewItems,
  loadReviewQueue,
  loadSkuLineup,
  ReviewApiError,
  reviewItemCropUrl,
  signOffReview,
  submitReviewDecision,
} from "./api";

const VERSION_ID = "11111111-1111-4111-8111-111111111111";
const ANNOTATION_ID = "22222222-2222-4222-8222-222222222222";
const IMAGE_ID = "33333333-3333-4333-8333-333333333333";
const SKU_ID = "44444444-4444-4444-8444-444444444444";
const UNKNOWN_SKU_ID = "00000000-0000-0000-0000-000000000001";
const REFERENCE_ID = "77777777-7777-4777-8777-777777777777";

describe("review API", () => {
  it.each([
    [UNKNOWN_SKU_ID, "Unknown / Other"],
    [null, null],
  ])("reads a queue item with SKU %s", async (skuId, skuName) => {
    const payload = queuePayload();
    const items = [{ ...payload.items[0], sku_id: skuId, sku_name: skuName }];

    const queue = await loadReviewQueue(VERSION_ID, async () => response({ ...payload, items }));

    expect(queue.items[0]).toMatchObject({ skuId, skuName });
  });

  it("approves several boxes at the revisions the reviewer saw", async () => {
    const { items } = await loadReviewQueue(VERSION_ID, async () => response(queuePayload()));
    const fetcher = vi.fn<typeof fetch>(async () => response({ approved_count: 1 }));

    await approveReviewItems(VERSION_ID, items, fetcher);

    const [url, request] = fetcher.mock.calls[0]!;
    expect(url).toBe(`/api/dataset-versions/${VERSION_ID}/review-items/bulk-approval`);
    expect(JSON.parse(String(request?.body))).toEqual({
      items: [{ annotation_id: ANNOTATION_ID, expected_revision: 3 }],
    });
    await expect(
      approveReviewItems(VERSION_ID, items, async () =>
        response({ detail: { code: "stale_revision" } }, 409),
      ),
    ).rejects.toMatchObject({ status: 409, code: "stale_revision" });
  });

  it("refuses a queue item of an unknown class", async () => {
    const payload = queuePayload();
    const items = [{ ...payload.items[0], class_type: "shelf" }];

    await expect(
      loadReviewQueue(VERSION_ID, async () => response({ ...payload, items })),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("parses visible risk reasons and submits revision-safe decisions", async () => {
    const fetcher = vi.fn(async () => response(queuePayload()));
    const queue = await loadReviewQueue(VERSION_ID, fetcher);

    expect(queue.items[0]?.riskReasons.map((reason) => reason.code)).toEqual([
      "hard_pair_confusion",
      "propagated_origin",
    ]);
    expect(queue.items[0]).toMatchObject({
      classType: "product",
      skuId: SKU_ID,
      skuName: "Lineup Cola 330 ml",
      needsOwnDecision: true,
    });
    expect(queue.unresolvedCount).toBe(1);
    expect(queue).toMatchObject({
      imageCount: 5,
      unfinishedImageCount: 1,
      unfinishedImages: [{ imageId: IMAGE_ID, imageName: "unfinished.jpg" }],
    });

    let capturedRequest: RequestInit | undefined;
    const decisionFetcher: typeof fetch = async (_input, request) => {
      capturedRequest = request;
      return response({ annotation: {}, decision: {} });
    };
    await submitReviewDecision(
      VERSION_ID,
      queue.items[0]!,
      "approve",
      decisionFetcher,
    );
    expect(capturedRequest?.method).toBe("POST");
    expect(capturedRequest?.headers).not.toHaveProperty("X-ShelfSight-Actor");
    expect(JSON.parse(String(capturedRequest?.body))).toEqual({
      expected_revision: 3,
      decision: "approve",
      note: null,
    });
  });

  it("rejects malformed projection paths and preserves stable API errors", async () => {
    const malformed = queuePayload();
    malformed.items[0]!.image_url = "https://example.com/private.jpg";
    await expect(
      loadReviewQueue(VERSION_ID, async () => response(malformed)),
    ).rejects.toMatchObject({ code: "invalid_response" });

    await expect(
      signOffReview(
        VERSION_ID,
        0,
        async () => response({ detail: { code: "review_signoff_blocked" } }, 409),
      ),
    ).rejects.toEqual(new ReviewApiError(409, "review_signoff_blocked"));
  });

  it("signs off with the number of photos left out", async () => {
    let body: unknown;
    const signoff = await signOffReview(VERSION_ID, 3, async (_input, request) => {
      body = JSON.parse(String(request?.body));
      return response({
        dataset_version_id: VERSION_ID,
        signed_by: "reviewer:qa",
        signed_at: "2026-09-21T08:00:00Z",
        reviewed_annotation_count: 10,
        risk_item_count: 1,
        left_out_image_count: 3,
      });
    });

    expect(body).toEqual({ left_out_image_count: 3 });
    expect(signoff.leftOutImageCount).toBe(3);
  });

  it("loads a SKU lineup and builds the crop of the revision under review", async () => {
    const fetcher = vi.fn(async () => response(lineupPayload()));
    const lineup = await loadSkuLineup(VERSION_ID, SKU_ID, fetcher);

    expect(fetcher).toHaveBeenCalledWith(
      `/api/dataset-versions/${VERSION_ID}/sku-lineup?sku_id=${SKU_ID}`,
      { headers: { Accept: "application/json" } },
    );
    expect(lineup).toEqual({
      skuId: SKU_ID,
      skuName: "Lineup Cola 330 ml",
      references: [
        {
          id: REFERENCE_ID,
          fileName: "cola-front.jpg",
          thumbnailUrl: `/api/sku-reference-images/${REFERENCE_ID}/media/thumbnail`,
        },
      ],
      items: [
        {
          annotationId: ANNOTATION_ID,
          revision: 3,
          imageId: IMAGE_ID,
          imageName: "review-shelf.jpg",
          cropUrl: `/api/annotations/${ANNOTATION_ID}/crop?revision=3`,
        },
      ],
      truncated: false,
    });

    const queue = await loadReviewQueue(VERSION_ID, async () => response(queuePayload()));
    expect(reviewItemCropUrl(queue.items[0]!)).toBe(
      `/api/annotations/${ANNOTATION_ID}/crop?revision=3`,
    );
  });

  it("refuses malformed lineups, invalid ids, and keeps stable lineup errors", async () => {
    const outside = lineupPayload();
    outside.items[0]!.crop_url = "https://example.com/crop.jpg";
    await expect(
      loadSkuLineup(VERSION_ID, SKU_ID, async () => response(outside)),
    ).rejects.toMatchObject({ code: "invalid_response" });

    const unsafeReference = lineupPayload();
    unsafeReference.sku.reference_images[0]!.thumbnail_url = "/api\\..\\private.jpg";
    await expect(
      loadSkuLineup(VERSION_ID, SKU_ID, async () => response(unsafeReference)),
    ).rejects.toMatchObject({ code: "invalid_response" });

    await expect(
      loadSkuLineup(VERSION_ID, SKU_ID, async () => response({ ...lineupPayload(), items: null })),
    ).rejects.toMatchObject({ code: "invalid_response" });

    const fetcher = vi.fn();
    await expect(loadSkuLineup(VERSION_ID, "not-a-sku", fetcher)).rejects.toEqual(
      new ReviewApiError(400, "invalid_id"),
    );
    expect(fetcher).not.toHaveBeenCalled();

    await expect(
      loadSkuLineup(
        VERSION_ID,
        SKU_ID,
        async () => response({ detail: { code: "sku_not_found", message: "SKU does not exist" } }, 404),
      ),
    ).rejects.toEqual(new ReviewApiError(404, "sku_not_found"));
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
    ],
    truncated: false,
  };
}

function queuePayload() {
  return {
    dataset_version_id: VERSION_ID,
    status: "open",
    total_risk_items: 1,
    unresolved_count: 1,
    resolved_count: 0,
    image_count: 5,
    unfinished_image_count: 1,
    unfinished_images: [{ image_id: IMAGE_ID, image_name: "unfinished.jpg" }],
    signoff: null,
    items: [
      {
        annotation_id: ANNOTATION_ID,
        annotation_revision: 3,
        image_id: IMAGE_ID,
        image_name: "review-shelf.jpg",
        image_url: `/api/images/${IMAGE_ID}/media/canonical`,
        class_type: "product",
        sku_id: SKU_ID,
        sku_name: "Lineup Cola 330 ml",
        risk_score: 160,
        needs_own_decision: true,
        resolved: false,
        risk_reasons: [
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
      },
    ],
  };
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
