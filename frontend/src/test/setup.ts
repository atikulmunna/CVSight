import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => cleanup());

// Tests use made-up pointers, and jsdom refuses to capture a pointer that is not active.
Element.prototype.setPointerCapture = () => undefined;
