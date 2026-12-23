import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

Object.defineProperty(HTMLMediaElement.prototype, "play", {
	configurable: true,
	writable: true,
	value: vi.fn().mockResolvedValue(undefined),
});

Object.defineProperty(HTMLMediaElement.prototype, "pause", {
	configurable: true,
	writable: true,
	value: vi.fn(),
});

afterEach(() => {
	cleanup();
});
