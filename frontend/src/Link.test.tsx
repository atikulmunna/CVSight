import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { Link } from "./Link";

afterEach(() => window.history.replaceState({}, "", "/"));

it("opens its page inside the app on a plain click", () => {
  const moved = vi.fn();
  window.addEventListener("popstate", moved);
  render(<Link href="/projects">Projects</Link>);

  // False means the browser was told not to load the page itself.
  expect(fireEvent.click(screen.getByRole("link"))).toBe(false);
  expect(window.location.pathname).toBe("/projects");
  expect(moved).toHaveBeenCalledTimes(1);
  window.removeEventListener("popstate", moved);
});

it("adds no history entry for the page that is already open", () => {
  window.history.replaceState({}, "", "/projects");
  const entries = window.history.length;
  render(<Link href="/projects">Projects</Link>);

  fireEvent.click(screen.getByRole("link"));
  expect(window.history.length).toBe(entries);
});

it.each([
  ["Ctrl", { ctrlKey: true }],
  ["Cmd", { metaKey: true }],
  ["Shift", { shiftKey: true }],
  ["Alt", { altKey: true }],
])("leaves a click with %s to the browser", (_key, modifier) => {
  const onFollow = vi.fn();
  render(<Link href="/projects" onFollow={onFollow}>Projects</Link>);
  // jsdom would report that it cannot open a page.
  const stop = vi.fn((event: Event) => {
    expect(event.defaultPrevented).toBe(false);
    event.preventDefault();
  });
  document.addEventListener("click", stop);

  fireEvent.click(screen.getByRole("link"), modifier);

  document.removeEventListener("click", stop);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(onFollow).not.toHaveBeenCalled();
  expect(window.location.pathname).toBe("/");
});

it("lets the page decide when to follow it", () => {
  const onFollow = vi.fn();
  render(<Link href="/projects" onFollow={onFollow}>Projects</Link>);

  fireEvent.click(screen.getByRole("link"));
  expect(onFollow).toHaveBeenCalledTimes(1);
  expect(window.location.pathname).toBe("/");
});
