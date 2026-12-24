import { reviewItemLabel, type ReviewItem } from "./api";

// An empty value shows every item.
export type QueueFilter = { reason: string; sku: string };

export type FilterOption = { value: string; label: string; count: number };

export type FilteredQueue = {
  // The choices in effect.
  filter: QueueFilter;
  reasons: FilterOption[];
  skus: FilterOption[];
  shown: ReviewItem[];
};

export const NO_FILTER: QueueFilter = { reason: "", sku: "" };

// A choice that no item matches any more falls back to showing all, so the queue never
// looks empty while items remain.
export function filterQueue(items: ReviewItem[], wanted: QueueFilter): FilteredQueue {
  const reasons = countOptions(
    items.flatMap((item) => item.riskReasons.map(({ code, label }) => ({ value: code, label }))),
  );
  const reason = keepIfOffered(reasons, wanted.reason);
  const withReason = items.filter(
    (item) => !reason || item.riskReasons.some(({ code }) => code === reason),
  );
  const skus = countOptions(
    withReason.map((item) => ({ value: skuValue(item), label: reviewItemLabel(item) })),
  ).sort((left, right) => left.label.localeCompare(right.label));
  const sku = keepIfOffered(skus, wanted.sku);
  return {
    filter: { reason, sku },
    reasons,
    skus,
    shown: withReason.filter((item) => !sku || skuValue(item) === sku),
  };
}

// Boxes without a SKU are told apart by class: unassigned products, gaps, shelf labels.
function skuValue(item: ReviewItem): string {
  return item.skuId ?? item.classType;
}

function countOptions(entries: Array<{ value: string; label: string }>): FilterOption[] {
  const options = new Map<string, FilterOption>();
  for (const { value, label } of entries) {
    const count = (options.get(value)?.count ?? 0) + 1;
    options.set(value, { value, label, count });
  }
  return [...options.values()];
}

function keepIfOffered(options: FilterOption[], value: string): string {
  return options.some((option) => option.value === value) ? value : "";
}
