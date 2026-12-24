// Opens a page of the app without loading the app again.
export function navigate(path: string) {
  if (path === window.location.pathname + window.location.search) {
    return;
  }
  window.history.pushState({}, "", path);
  // The router listens for popstate, which the browser sends only for Back and Forward.
  window.dispatchEvent(new PopStateEvent("popstate"));
}
