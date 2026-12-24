import { useEffect } from "react";

const APP_NAME = "CVSight";

// Names the browser tab after the open page, most specific part first. Parts that are not
// known yet are left out.
export function usePageTitle(...parts: Array<string | null | undefined>) {
  const title = [...parts, APP_NAME].filter(Boolean).join(" - ");
  useEffect(() => {
    document.title = title;
    return () => {
      document.title = APP_NAME;
    };
  }, [title]);
}
