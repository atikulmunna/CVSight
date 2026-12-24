import { useEffect, useRef } from "react";

import { reviewItemCropUrl, reviewItemLabel, type ReviewItem } from "./api";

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
  const cardRef = useRef<HTMLButtonElement>(null);

  // The keyboard and a decision can open an item that is scrolled out of the list.
  useEffect(() => {
    if (selected) {
      cardRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [selected]);

  return (
    <button
      type="button"
      ref={cardRef}
      className={`review-item ${selected ? "is-selected" : ""}`}
      onClick={onSelect}
      disabled={disabled}
    >
      <span className="review-rank">{rank}</span>
      <img className="review-item-crop" src={reviewItemCropUrl(item)} alt="" loading="lazy" />
      <span className="review-item-copy">
        <strong>{reviewItemLabel(item)}</strong>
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
