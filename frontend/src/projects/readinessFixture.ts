// A readiness response as the API sends it, for tests.
export function readinessResponse(versionId: string) {
  return {
    dataset_version_id: versionId,
    images: { total: 10, finished: 6 },
    boxes: 130,
    products_without_sku: 7,
    min_sku_boxes: 20,
    sku_count: 2,
    scarce_sku_count: 1,
    skus: [
      {
        sku_id: "55555555-5555-4555-8555-555555555555",
        name: "Cola Zero",
        boxes: 3,
        previous_boxes: 5,
      },
      {
        sku_id: "66666666-6666-4666-8666-666666666666",
        name: "Cola",
        boxes: 120,
        previous_boxes: 0,
      },
    ],
    splits: [
      { name: "train", images: 4, boxes: 90 },
      { name: "valid", images: 1, boxes: 39 },
      { name: "test", images: 1, boxes: 1 },
    ],
    previous: { boxes: 128, added_images: 2, removed_images: 1 },
  };
}
