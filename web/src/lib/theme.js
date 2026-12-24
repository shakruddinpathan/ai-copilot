// Light/dark theme: saved as "theme" in localStorage (shared with the landing page), set on <html data-theme>.
import { useSyncExternalStore } from "react";

const listeners = new Set();
const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

export function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("theme", theme);
  for (const fn of listeners) fn();
}
export const useTheme = () => useSyncExternalStore(subscribe, () => document.documentElement.dataset.theme || "light", () => "light"); // the last one: while the page is rendered at build time
