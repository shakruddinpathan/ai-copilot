// Shared hooks: load data from the API, remember a page's filters, and the signed-in admin.
import { useCallback, useEffect, useRef, useState } from "react";
import { useOutletContext } from "react-router";
import { api } from "@/lib/api";

// { data, error, loading, reload, setData } for GET path. An answer that arrives after a newer request (or after
// setData, or after leaving the page) is dropped. On an error the last data stays.
export function useLoad(path) {
  const [state, setState] = useState({ data: null, error: "", loading: true });
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const id = ++latest.current;
    setState((s) => ({ ...s, loading: true }));
    try { const data = await api("GET", path); if (id === latest.current) setState({ data, error: "", loading: false }); }
    catch (e) { if (id === latest.current) setState((s) => ({ ...s, error: e.message, loading: false })); }
  }, [path]);
  useEffect(() => { reload(); return () => { latest.current++; }; }, [reload]);
  const setData = useCallback((data) => { latest.current++; setState({ data, error: "", loading: false }); }, []);
  return { ...state, reload, setData };
}

// useState that survives leaving the page and coming back; forgotten when another account signs in
const kept = new Map();
export const forgetKept = () => kept.clear();
export function useKept(key, initial) {
  const [value, set] = useState(() => (kept.has(key) ? kept.get(key) : typeof initial === "function" ? initial() : initial));
  return [value, (v) => { kept.set(key, v); set(v); }];
}

// Is the signed-in admin the account owner? For what to show only: the server checks every change itself.
export const useAdmin = () => useOutletContext()?.admin || {};
export const useOwner = () => useAdmin().role === "owner";
