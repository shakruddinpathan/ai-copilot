// Frontend build: React sources in web/ → static files in public/app/ (served by Vercel, or by server.js locally).
// Build with scripts/build-web.js: it also writes the landing and demo pages' content into their HTML.
// `npm run dev:web` serves the sources with hot reload and sends API calls to the Node server on port 3000.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const api = process.env.API_URL || "http://localhost:3000";

export default defineConfig({
  root: at("./web"),
  base: "/app/",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": at("./web/src") } },
  build: { outDir: at("./public/app"), emptyOutDir: true, rollupOptions: { input: Object.fromEntries(["admin", "index", "demo", "test"].map((p) => [p, at(`./web/${p}.html`)])) } },
  server: { port: 5173, proxy: { "/admin/api": api, "/auth": api, "/copilot": api, "/copilot-widget.js": api } },
  test: { environment: "jsdom", include: ["src/**/*.test.jsx"], restoreMocks: true },
});
