import type { ReviewItem } from "./api";
import { BulkApproval } from "./BulkApproval";
import type { FilteredQueue, FilterOption, QueueFilter } from "./queueFilter";

type QueueFiltersProps = {
  queue: FilteredQueue;
  // Grows whenever an item opens, which includes every reload of the queue.
  openCount: number;
  busy: boolean;
  onChange: (filter: QueueFilter) => void;
  onApprove: (items: ReviewItem[]) => void;
};

// Narrows the queue. Only a narrowed queue can be approved together, so the whole queue
// never passes in one step.
export function QueueFilters({
  queue: { filter, reasons, skus, shown },
  openCount,
  busy,
  onChange,
  onApprove,
}: QueueFiltersProps) {
  if (shown.length === 0) {
    return null;
  }
  return (
    <>
      <div className="review-filters">
        <FilterSelect
          label="Reason"
          allLabel="All reasons"
          value={filter.reason}
          options={reasons}
          disabled={busy}
          onChange={(reason) => onChange({ ...filter, reason })}
        />
        <FilterSelect
          label="SKU"
          allLabel="All SKUs"
          value={filter.sku}
          options={skus}
          disabled={busy}
          onChange={(sku) => onChange({ ...filter, sku })}
        />
      </div>
      {(filter.reason || filter.sku) && (
        <BulkApproval
          // Another group or a reloaded queue needs a new confirmation.
          key={`${filter.reason}:${filter.sku}:${openCount}`}
          shown={shown}
          busy={busy}
          onApprove={onApprove}
        />
      )}
    </>
  );
}

function FilterSelect({
  label,
  allLabel,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  allLabel: string;
  value: string;
  options: FilterOption[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => {
        // A focused select takes the arrow keys, and the reviewer wants the queue next.
        event.target.blur();
        onChange(event.target.value);
      }}
    >
      <option value="">{allLabel}</option>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {`${option.label} (${option.count})`}
        </option>
      ))}
    </select>
  );
}
