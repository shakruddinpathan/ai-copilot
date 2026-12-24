// @vitest-environment node
// The public pages render without a browser (as scripts/build-web.js does) and hold their whole content and links.
import { expect, test } from "vitest";
import { render } from "./render";

const links = (html) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

test("landing: every section, plan and answer is in the HTML, and every #link has its section", () => {
  const html = render("landing");
  for (const t of ["actually does the work inside your product", "Live in three steps", "Copilot vs a regular chatbot", "Safe by design, not by prompt", "$49", "Do I need to write integration code?", "No. Copilot reads your OpenAPI"]) expect(html).toContain(t);
  expect(html.match(/<h1/g)).toHaveLength(1);
  const to = links(html);
  for (const a of ["/admin", "/demo", "/test.html"]) expect(to).toContain(a);
  for (const a of to.filter((x) => /^\/?#/.test(x))) expect(html).toContain(`id="${a.replace(/^\/?#/, "")}"`);
  expect(html).not.toMatch(/campaign|advertiser|publisher|demo panel/i);
});

test("demo: the two ways in lead to their wizard steps", () => {
  const html = render("demo");
  expect(links(html)).toEqual(expect.arrayContaining(["/admin?start=mcp", "/admin?start=api"]));
  expect(html).toContain("Setup only reads.");
  expect(html).not.toMatch(/campaign|advertiser|publisher|panel-data|demo-identity/i);
});
