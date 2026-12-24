// Builds the frontend (web/ → public/app/), then writes the landing and demo pages' content into their HTML files,
// so search engines and visitors get the full page before any JavaScript runs. React takes the page over in the browser.
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = path.join(ROOT, "public/app"), TMP = path.join(OUT, ".render"); // inside the project, so the render code finds react
const MARK = "<!--page-->";

process.chdir(ROOT);
await build();
try {
  await build({ logLevel: "warn", build: { ssr: "src/site/render.jsx", outDir: TMP } });
  const { render } = await import(pathToFileURL(path.join(TMP, "render.js")).href);
  for (const [file, page] of [["index.html", "landing"], ["demo.html", "demo"]]) {
    const html = await readFile(path.join(OUT, file), "utf8"), content = render(page);
    if (!html.includes(MARK) || !content.includes("<h1")) throw new Error(`${file}: the page content could not be written into it`);
    await writeFile(path.join(OUT, file), html.replace(MARK, () => content));
    console.log(`${file}: ${Math.round(content.length / 1024)} kB of page content written`);
  }
} finally { await rm(TMP, { recursive: true, force: true }); }
