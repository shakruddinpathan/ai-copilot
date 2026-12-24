// The admin panel: checks the session, then shows the sign-in pages or the panel. Pages live at #/<page>.
import { useEffect, useState } from "react";
import { HashRouter, Navigate, Route, Routes } from "react-router";
import { Toaster } from "sonner";
import { Shell } from "@/components/shell";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { PAGES } from "@/lib/pages";
import { useTheme } from "@/lib/theme";
import { AuthPage } from "@/pages/auth";
import { NotMoved } from "@/pages/not-moved";

// What the URL asks for: a reset link (/admin/reset-password#token=…), a Google error, or a start from /demo.
// The token and the error leave the address bar (and the history) right away.
export function readStart({ pathname, search, hash } = window.location) {
  const query = new URLSearchParams(search);
  if (pathname.endsWith("/reset-password")) {
    const resetToken = new URLSearchParams(hash.slice(1)).get("token");
    history.replaceState(null, "", pathname.replace(/\/reset-password$/, ""));
    return resetToken ? { view: "reset", resetToken, link: true } : { view: "forgot", invalidLink: true, link: true };
  }
  const googleError = query.get("auth_error");
  if (googleError) history.replaceState(null, "", pathname + hash);
  return { view: ["mcp", "api"].includes(query.get("start")) ? "signup" : "login", googleError };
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
        : me === null ? <AuthPage start={auth} onSignedIn={setMe} />
          : <HashRouter><Routes>
            <Route element={<Shell me={me} onLogout={logout} />}>
              {PAGES.map((p) => <Route key={p.id} path={`${p.id}/*`} element={<NotMoved page={p} />} />)}
              <Route path="*" element={<Navigate to="/setup" replace />} />
            </Route>
          </Routes></HashRouter>}
      <Toaster theme={theme} position="bottom-right" />
    </>
  );
}
