// In the browser: React takes over the built HTML without changing it, even for a dark-mode visitor; the theme button works.
import { afterEach, expect, test, vi } from "vitest";
import { act } from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { PAGES } from "./pages";
import { render } from "./render";

let root;
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; delete document.documentElement.dataset.theme; localStorage.clear(); });

test.each(["landing", "demo"])("%s: hydrates cleanly in dark mode, then switches to light", async (name) => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  document.documentElement.dataset.theme = "dark";
  const errors = vi.spyOn(console, "error").mockImplementation(() => {}), onRecoverableError = vi.fn(), Page = PAGES[name];
  const box = document.body.appendChild(document.createElement("div"));
  box.innerHTML = render(name);
  await act(async () => { root = hydrateRoot(box, <Page />, { onRecoverableError }); });
  expect(onRecoverableError).not.toHaveBeenCalled(); expect(errors).not.toHaveBeenCalled();
  const toggle = box.querySelector('[aria-label="Switch to light mode"]');
  await act(async () => toggle.click());
  expect(document.documentElement.dataset.theme).toBe("light"); expect(localStorage.getItem("theme")).toBe("light");
  expect(box.querySelector('[aria-label="Switch to dark mode"]')).toBeTruthy();
});
