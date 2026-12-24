// The admin panel: checks the session, then shows the sign-in pages or the panel. Pages live at #/<page>.
import { useEffect, useState } from "react";
import { HashRouter, Navigate, Route, Routes } from "react-router";
import { Toaster } from "sonner";
import { Confirmer } from "@/components/confirm";
import { Shell } from "@/components/shell";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { forgetKept } from "@/lib/hooks";
import { PAGES } from "@/lib/pages";
import { useTheme } from "@/lib/theme";
import { AiActionsPage } from "@/pages/ai-actions";
import { AiSettingsPage } from "@/pages/ai-settings";
import { AnalyticsPage } from "@/pages/analytics";
import { AuthPage } from "@/pages/auth";
import { InboxPage } from "@/pages/inbox";
import { KnowledgePage } from "@/pages/knowledge";
import { McpServersPage } from "@/pages/mcp-servers";
import { SetupPage } from "@/pages/setup";
import { TrainingPage } from "@/pages/training";
import { WidgetPage } from "@/pages/widget";

const PAGE = { "ai-actions": AiActionsPage, "ai-settings": AiSettingsPage, analytics: AnalyticsPage, inbox: InboxPage, knowledge: KnowledgePage, "mcp-servers": McpServersPage, setup: SetupPage, training: TrainingPage, widget: WidgetPage };

// What the URL asks for: a reset link (/admin/reset-password#token=…), a Google error, a start from /demo
// (?start=mcp|api: sign up, then that wizard step) or the way back from an MCP vendor's sign-in (?mcp=connected|error).
// All of them leave the address bar (and the history) right away.
export function readStart({ pathname, search, hash } = window.location) {
  const query = new URLSearchParams(search);
  if (pathname.endsWith("/reset-password")) {
    const resetToken = new URLSearchParams(hash.slice(1)).get("token");
    history.replaceState(null, "", pathname.replace(/\/reset-password$/, ""));
    return resetToken ? { view: "reset", resetToken, link: true } : { view: "forgot", invalidLink: true, link: true };
  }
  const googleError = query.get("auth_error");
  if (googleError) history.replaceState(null, "", pathname + hash);
  const step = { mcp: "mcp", api: "connect" }[query.get("start")], back = query.get("mcp");
  if (step) history.replaceState(null, "", `${pathname}#/setup/${step}`);
  if (back) history.replaceState(null, "", `${pathname}#/setup/mcp?signin=${back === "connected" ? "connected" : "error"}`);
  return { view: step ? "signup" : "login", googleError };
}

export function App({ start }) {
  const [me, setMe] = useState(start.link ? null : undefined); // undefined = checking, null = signed out
  const [auth, setAuth] = useState(start);
  const theme = useTheme();
  useEffect(() => { if (!start.link) api("GET", "/me").then(setMe, () => setMe(null)); }, [start]);
  const logout = async () => { await api("POST", "/logout", {}).catch(() => {}); setAuth({ view: "login" }); setMe(null); };

  return (
    <>
      {me === undefined ? <div className="grid gap-3 p-8" aria-busy="true" aria-label="Loading"><Skeleton className="h-14" /><Skeleton className="h-44" /></div>
        : me === null ? <AuthPage start={auth} onSignedIn={(m) => { forgetKept(); setMe(m); }} />
          : <HashRouter><Routes>
            <Route element={<Shell me={me} onLogout={logout} />}>
              {PAGES.map((p) => { const Page = PAGE[p.id]; return <Route key={p.id} path={`${p.id}/*`} element={<Page />} />; })}
              <Route path="*" element={<Navigate to="/setup" replace />} />
            </Route>
          </Routes></HashRouter>}
      <Confirmer />
      <Toaster theme={theme} position="bottom-right" />
    </>
  );
}
