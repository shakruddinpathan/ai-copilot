// Entry of the public pages (landing, demo). Built pages already hold their content, so React only takes it over;
// the dev server's pages are empty and are rendered here.
import { createRoot, hydrateRoot } from "react-dom/client";
import { PAGES } from "./pages";
import "../index.css";

const root = document.getElementById("root"), Page = PAGES[root.dataset.page];
if (root.firstElementChild) hydrateRoot(root, <Page />);
else createRoot(root).render(<Page />);
