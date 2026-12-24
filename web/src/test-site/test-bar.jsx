// "Test as" bar: who the copilot thinks you are. The logged-in admin picks a company and role, our API signs a 1-hour test
// identity, and the widget gets it the way a client's site passes one: window.CopilotSettings = { userToken }.
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

let loading;
const loadWidget = () => (window.CopilotWidget ? Promise.resolve() : (loading ||= new Promise((ok, no) => {
  const s = Object.assign(document.createElement("script"), { src: "/copilot-widget.js", onload: ok, onerror: () => { loading = null; s.remove(); no(new Error("The chat widget could not be loaded. Try again.")); } });
  document.body.append(s);
})));

function useTestIdentity() {
  const [state, setState] = useState({ banner: "", error: "" });
  const timer = useRef(0), latest = useRef(0);
  const stop = () => { latest.current++; clearInterval(timer.current); };
  async function start(who, companyName) {
    const run = ++latest.current; // a newer choice wins over a slower, older one
    try {
      const r = await api("POST", "/test-identity", who);
      await loadWidget();
      if (run !== latest.current) return;
      window.CopilotSettings = { userToken: r.userToken };
      if (window.copilot) window.copilot.setUserToken(r.userToken);
      else window.copilot = window.CopilotWidget.mount({ endpoint: "/copilot", userToken: r.userToken, title: `${companyName} Copilot`, storageKey: "copilot-test", hint: "Test identity: changes still ask for confirmation." });
      setState({ error: "", banner: `Testing as ${r.role || "a signed-in user with no role"} in ${r.company.name}. Write actions still need confirmation.` });
      clearInterval(timer.current);
      timer.current = setInterval(() => start(who, companyName), (r.expiresIn - 300) * 1000); // a fresh token before this one expires
    } catch (e) { if (run === latest.current) setState({ banner: "", error: e.message }); }
  }
  return { ...state, start, stop };
}

const field = "h-9 w-full min-w-0 rounded-md border border-gray-700 bg-gray-800 px-2.5 text-base text-gray-50 outline-none focus-visible:ring-2 focus-visible:ring-blue-400 md:text-sm";
const Labelled = ({ text, children }) => <label className="grid gap-1 text-xs text-gray-400 sm:w-42">{text}{children}</label>;

export function TestBar() {
  const [options, setOptions] = useState(null), [failed, setFailed] = useState(null), [who, setWho] = useState(null);
  const { banner, error, start, stop } = useTestIdentity();
  const roles = options?.companies.find((c) => c.id === who.companyId)?.roles || [];
  const set = (change) => setWho({ ...who, ...change });
  const use = (w, companies) => start(w, companies.find((c) => c.id === w.companyId)?.name);

  useEffect(() => {
    let here = true;
    api("GET", "/test-identity").then((o) => {
      if (!here) return;
      const first = { companyId: o.companies[0].id, role: o.companies[0].roles[0] || "", userName: o.admin?.name || "", userEmail: o.admin?.email || "" };
      setOptions(o); setWho(first);
      use(first, o.companies);
    }).catch((e) => { if (here) setFailed(e); });
    return () => { here = false; stop(); };
  }, []);

  return (
    <>
      <div role="region" aria-label="Test as" className="bg-gray-900 text-sm text-gray-50">
        <div className="mx-auto max-w-6xl px-6 py-3">
          {failed ? <p>{failed.status === 401 ? <>Log in to the admin panel to use the test page. <a href="/admin" className="text-blue-300 underline">Open the admin panel</a></> : `Couldn't load the test identity options: ${failed.message}`}</p>
          : !options ? <p>Loading…</p>
          : (
            <form className="grid grid-cols-2 items-end gap-x-3.5 gap-y-2.5 sm:flex sm:flex-wrap" onSubmit={(e) => { e.preventDefault(); use(who, options.companies); }}>
              <strong className="col-span-2 sm:pb-2">Test as</strong>
              <Labelled text="Company"><select className={field} value={who.companyId} onChange={(e) => set({ companyId: e.target.value, role: options.companies.find((c) => c.id === e.target.value).roles[0] || "" })}>{options.companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Labelled>
              <Labelled text="Role"><select className={field} value={who.role} onChange={(e) => set({ role: e.target.value })}>{roles.length ? roles.map((r) => <option key={r}>{r}</option>) : <option value="">No roles yet</option>}</select></Labelled>
              <Labelled text="Test user name (optional)"><input className={field} maxLength={120} value={who.userName} onChange={(e) => set({ userName: e.target.value })} /></Labelled>
              <Labelled text="Email (optional)"><input className={field} type="email" maxLength={200} value={who.userEmail} onChange={(e) => set({ userEmail: e.target.value })} /></Labelled>
              <button className="col-span-2 h-9 rounded-md bg-blue-600 px-3.5 font-semibold text-white outline-none hover:bg-blue-700 focus-visible:ring-2 focus-visible:ring-blue-300">Use this identity</button>
              {error && <p role="alert" className="col-span-2 text-red-300 sm:pb-2">{error}</p>}
            </form>
          )}
        </div>
      </div>
      <div role="status">{banner && <p className="border-b border-amber-300 bg-amber-100 text-sm text-amber-900"><span className="mx-auto block max-w-6xl px-6 py-2">{banner}</span></p>}</div>
    </>
  );
}
