import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DEMO_FIXTURE } from "./demoFixture";
import { SelectionDetails } from "./SelectionDetails";

// The inside of the preview, in the narrowest side panel.
const FRAME = { width: 230, height: 158 };

describe("SelectionDetails", () => {
  it.each([
    ["a large box", 480, 830],
    ["a tall box", 38, 102],
    ["a wide box", 900, 60],
  ])("shows the whole of %s", (_name, width, height) => {
    const scale = previewScale(width, height);

    expect(width * scale).toBeLessThanOrEqual(FRAME.width);
    expect(height * scale).toBeLessThanOrEqual(FRAME.height);
  });

  it("does not enlarge a tiny box beyond what the photo can show", () => {
    expect(previewScale(8, 10)).toBe(5);
  });
});

function previewScale(width: number, height: number): number {
  const box = { ...DEMO_FIXTURE.annotations[0]!, width, height };
  render(
    <SelectionDetails
      fixture={DEMO_FIXTURE}
      box={box}
      onAccept={vi.fn()}
      onReject={vi.fn()}
      onFlag={vi.fn()}
      onDuplicate={vi.fn()}
      onShelfRowChange={vi.fn()}
      onClassChange={vi.fn()}
      showVerificationActions={false}
      lockGapClass={false}
    />,
  );
  const drawnWidth = parseFloat(screen.getByLabelText("Selected product crop").style.backgroundSize);
  return drawnWidth / DEMO_FIXTURE.images[box.imageIndex]!.width;
}
