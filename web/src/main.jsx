// Admin panel entry.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App, readStart } from "./app";
import "./index.css";

const start = readStart(); // once: it removes the reset token from the address bar
createRoot(document.getElementById("root")).render(<StrictMode><App start={start} /></StrictMode>);
