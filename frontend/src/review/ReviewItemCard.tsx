import { skuLabel } from "../canvas/model";
import { reviewItemCropUrl, type ReviewItem } from "./api";

type ReviewItemCardProps = {
  item: ReviewItem;
  rank: number;
  // The box's shelf row and place, known only while its photo is open.
  position: string | undefined;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
};

export function ReviewItemCard({
  item,
  rank,
  position,
  selected,
  disabled,
  onSelect,
}: ReviewItemCardProps) {
  return (
    <button
      type="button"
      className={`review-item ${selected ? "is-selected" : ""}`}
      onClick={onSelect}
      disabled={disabled}
    >
      <span className="review-rank">{rank}</span>
      <img className="review-item-crop" src={reviewItemCropUrl(item)} alt="" loading="lazy" />
      <span className="review-item-copy">
        <strong>{skuLabel({ ...item, sku: item.skuName ?? "" })}</strong>
        <span className="review-item-place" title={item.imageName}>
          {position ? `${position} · ${item.imageName}` : item.imageName}
        </span>
        <span>Risk score {item.riskScore}</span>
        <span className="review-reasons">
          {item.riskReasons.map((reason) => (
            <span key={reason.code}>{reason.label}</span>
          ))}
        </span>
      </span>
    </button>
  );
}
