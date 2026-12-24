// Page → HTML text, used by scripts/build-web.js. No browser here: no window or document while rendering.
import { renderToString } from "react-dom/server";
import { PAGES } from "./pages";

export const render = (name) => { const Page = PAGES[name]; return renderToString(<Page />); };
