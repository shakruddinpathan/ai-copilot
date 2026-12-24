// Light/dark theme: saved as "theme" in localStorage (shared with the landing page), set on <html data-theme>.
import { useSyncExternalStore } from "react";

const root = document.documentElement;
const listeners = new Set();
const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

export function setTheme(theme) {
  root.dataset.theme = theme;
  localStorage.setItem("theme", theme);
  for (const fn of listeners) fn();
}
export const useTheme = () => useSyncExternalStore(subscribe, () => root.dataset.theme || "light");
