// A made-up client website for testing the embedded widget like a real install. It keeps its own look on purpose
// (blue, always light): only the bar on top is ours.
import { TestBar } from "./test-bar";

const Wrap = ({ className = "", ...props }) => <div className={`mx-auto max-w-6xl px-6 ${className}`} {...props} />;
const CARDS = [
  ["Your admin session", "The page asks our API for a signed test identity for the company and role you pick. It expires after an hour."],
  ["Same as a real site", <>The identity reaches the widget as <code className="font-mono text-[13px] wrap-break-word">{"window.CopilotSettings = { userToken }"}</code>, exactly as a client's site passes it.</>],
  ["Real permissions", "The copilot acts with that role's permissions. Changes still ask for confirmation first."],
  ["Kept out of analytics", "Conversations from this page are marked as tests and never count in your analytics."],
];

export const TestSite = () => (
  <div id="top" className="min-h-dvh bg-white font-[system-ui,sans-serif] text-base text-gray-800">
    <TestBar />
    <header className="sticky top-0 z-10 border-b border-gray-200 bg-white">
      <Wrap className="flex h-16 items-center justify-between">
        <a href="#top" className="text-xl font-extrabold tracking-tight">Client <span className="text-blue-600">Test Site</span></a>
        <nav aria-label="Main" className="hidden gap-6 text-[15px] text-gray-600 sm:flex">{["Features", "About", "Contact"].map((x) => <a key={x} href={`#${x.toLowerCase()}`} className="hover:text-gray-900">{x}</a>)}</nav>
      </Wrap>
    </header>
    <main>
      <section className="bg-linear-to-b from-blue-50 to-white py-16 sm:py-22"><Wrap>
        <h1 className="max-w-2xl text-3xl font-bold sm:text-[44px] sm:leading-[1.15]">A sample client website</h1>
        <p className="mt-4 mb-7 max-w-xl text-lg text-gray-600">This page stands in for a company's own site with the copilot widget embedded. Pick a company and role above, then open the chat in the bottom-right corner.</p>
        <a href="#features" className="inline-block rounded-lg border border-blue-200 px-4.5 py-2.5 font-semibold text-blue-600 hover:bg-blue-50">How testing works</a>
      </Wrap></section>
      <section id="features" className="py-16"><Wrap className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
        {CARDS.map(([title, text]) => <div key={title} className="rounded-xl border border-gray-200 p-6"><h2 className="mb-2 text-lg font-semibold">{title}</h2><p className="text-gray-500">{text}</p></div>)}
      </Wrap></section>
      <section id="about" className="bg-gray-50 py-14"><Wrap>
        <h2 className="mb-3 text-2xl font-bold">About us</h2>
        <p className="max-w-3xl text-gray-600">Lorem ipsum dolor sit amet, consectetur adipiscing elit. Integer posuere erat a ante venenatis dapibus. Questions? Use the chat in the bottom-right corner.</p>
      </Wrap></section>
    </main>
    <footer id="contact" className="border-t border-gray-200 py-7 text-sm text-gray-500"><Wrap>© 2026 Client Test Site · hello@client-test.example</Wrap></footer>
  </div>
);
