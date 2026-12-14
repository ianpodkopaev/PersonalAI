import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

// Node 26 exposes its own experimental `localStorage` global (undefined
// without --localstorage-file), which shadows jsdom's. Vitest only copies a
// window key when it is absent from the Node global, so wire jsdom's storage
// in here explicitly.
if (typeof globalThis.localStorage === "undefined") {
  const jsdomWindow = (globalThis as Record<string, unknown>).jsdom as
    | { window?: { localStorage?: Storage; sessionStorage?: Storage } }
    | undefined;
  const storage = jsdomWindow?.window;
  if (storage) {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => storage.localStorage,
    });
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get: () => storage.sessionStorage,
    });
  }
}

// Mock thinking-orbs — its canvas/IntersectionObserver rendering has no
// jsdom equivalent.
vi.mock("thinking-orbs", () => ({
  ThinkingOrb: () => null,
}));

afterEach(() => {
  cleanup();
});
