import type { AnchorHTMLAttributes, MouseEvent } from "react";

import { navigate } from "./navigation";

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "onClick"> & {
  href: string;
  // Replaces the plain click, for a page that has something to finish before it closes.
  onFollow?: () => void;
};

// A link to a page of the app. A plain click stays in the app; clicks that open a new tab
// or window are left to the browser.
export function Link({ href, onFollow, ...attributes }: LinkProps) {
  function follow(event: MouseEvent) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    if (onFollow) {
      onFollow();
    } else {
      navigate(href);
    }
  }

  return <a {...attributes} href={href} onClick={follow} />;
}
