import type { CSSProperties } from "react";

import type { AnnotationBox, FixtureImage } from "./model";

// A box shown on its own by drawing the whole photo, scaled, as a background centred on
// the box, whatever the size of the element. The browser decodes the photo once however
// many crops show it.
export function cropStyle(
  box: AnnotationBox,
  image: FixtureImage,
  scale: number,
): CSSProperties {
  const centerX = box.x - image.x + box.width / 2;
  const centerY = box.y - image.y + box.height / 2;
  return {
    backgroundImage: `url("${image.url}")`,
    backgroundSize: `${image.width * scale}px ${image.height * scale}px`,
    // 50% centres the photo itself, and the rest moves the box to that place.
    backgroundPosition:
      `calc(50% + ${(image.width / 2 - centerX) * scale}px) ` +
      `calc(50% + ${(image.height / 2 - centerY) * scale}px)`,
  };
}
