// One-tag embed: <script src=".../copilot-widget.js" data-site-key="pk_...">. Loads the company's settings, mounts the
// widget as window.copilot and shows it only on the pages the company chose.
const pick = (from, names) => Object.fromEntries(names.filter((n) => from[n]).map((n) => [n, from[n]]));

// Page rules: on all pages, only on some, or everywhere except some. "*" stands for anything.
export function pageRule({ showOn, pagePatterns }) {
  const patterns = (pagePatterns || []).map((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}/?$`));
  return (path) => !showOn || showOn === "all" || patterns.some((r) => r.test(path)) === (showOn === "only");
}

export function autoMount(script) {
  const { siteKey } = script.dataset, endpoint = new URL(script.src, location.href).origin + "/copilot";
  const start = async () => {
    let cfg = {};
    try { cfg = await (await fetch(endpoint + "/config", { headers: { "X-Copilot-Key": siteKey } })).json(); } catch { /* the widget still works with its defaults */ }
    const copilot = window.copilot = window.CopilotWidget.mount({
      endpoint, apiKey: siteKey, storageKey: "copilot-" + siteKey.slice(0, 10),
      ...pick(cfg, ["title", "brandColor", "avatarUrl", "position", "launcherIcon", "launcherImageUrl", "logoUrl"]), ...(cfg.welcome && { greeting: cfg.welcome }),
      ...window.CopilotConfig,
      ...pick(window.CopilotSettings || {}, ["userToken"]),
    });
    const shown = pageRule(cfg);
    let last = "";
    const check = () => { // again after every navigation, also in single-page apps
      if (location.href === last) return;
      last = location.href;
      const on = shown(location.pathname);
      copilot.style.display = on ? "" : "none";
      if (!on) copilot.close();
    };
    check(); addEventListener("popstate", check); setInterval(check, 1000);
  };
  if (document.body) start(); else addEventListener("DOMContentLoaded", start);
}
