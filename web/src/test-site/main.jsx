// Entry of the test website (/test.html).
import { createRoot } from "react-dom/client";
import { TestSite } from "./test-site";
import "../index.css";

createRoot(document.getElementById("root")).render(<TestSite />);
