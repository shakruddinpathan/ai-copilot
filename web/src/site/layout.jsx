// What the public pages share: header, footer, section titles, link buttons.
import { useEffect, useState } from "react";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export const Container = ({ className, ...props }) => <div className={cn("mx-auto w-full max-w-6xl px-4 sm:px-8", className)} {...props} />;
export const LinkButton = ({ href, big, className, children, ...props }) => <Button asChild className={cn(big && "h-11 px-6 text-[15px]", className)} {...props}><a href={href}>{children}</a></Button>;
const Brand = () => <a href="/" className="flex w-fit items-center gap-2.5 rounded-md text-[15px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring"><Logo className="size-7" />Copilot</a>;
const quiet = "rounded-md text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring";

export const Section = ({ id, tinted, className, children }) => <section id={id} className={cn("py-16 sm:py-24", tinted && "border-y bg-muted/40", className)}><Container>{children}</Container></section>;
export const SectionHead = ({ eyebrow, title, children }) => (
  <div className="mx-auto mb-10 max-w-2xl text-center sm:mb-14">
    <p className="mb-3 text-sm font-medium text-muted-foreground">{eyebrow}</p>
    <h2 className="text-3xl font-semibold text-balance sm:text-4xl">{title}</h2>
    {children && <p className="mt-4 text-base text-pretty text-muted-foreground sm:text-lg">{children}</p>}
  </div>
);

export function SiteHeader({ links = [], children }) {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const onScroll = () => setScrolled(scrollY > 8);
    onScroll();
    addEventListener("scroll", onScroll, { passive: true });
    return () => removeEventListener("scroll", onScroll);
  }, []);
  return (
    <>
      <a href="#main" className="fixed top-3 left-4 z-50 -translate-y-20 rounded-md bg-primary px-3.5 py-2 text-primary-foreground focus:translate-y-0">Skip to content</a>
      <header className={cn("sticky top-0 z-40 border-b bg-background/80 backdrop-blur-md transition-colors", !scrolled && "border-transparent")}>
        <Container className="flex h-16 items-center gap-6">
          <Brand />
          {links.length > 0 && <nav aria-label="Main" className="hidden gap-1 md:flex">{links.map(([href, label]) => <a key={href} href={href} className={cn(quiet, "px-3 py-1.5 font-medium hover:bg-accent")}>{label}</a>)}</nav>}
          <div className="ml-auto flex items-center gap-1 sm:gap-2"><LinkButton href="/admin" variant="ghost" size="sm" className="text-muted-foreground">Log in</LinkButton><ThemeToggle />{children}</div>
        </Container>
      </header>
    </>
  );
}

const FOOTER = [
  ["Product", [["/#features", "Features"], ["/#pricing", "Pricing"], ["/#security", "Security"]]],
  ["Try it", [["/demo", "Demo"], ["/test.html", "Test website"], ["/admin", "Admin"]]],
  ["Resources", [["/#faq", "FAQ"], ["/#how", "How it works"], ["mailto:hello@example.com", "Contact"]]],
];
export const SiteFooter = () => (
  <footer className="border-t py-12 text-[13px] text-muted-foreground">
    <Container className="grid grid-cols-2 gap-8 md:grid-cols-[2fr_1fr_1fr_1fr]">
      <div className="col-span-2 text-foreground md:col-span-1"><Brand /><p className="mt-3 max-w-xs text-muted-foreground">The AI copilot that answers questions and takes real actions in your SaaS.</p></div>
      {FOOTER.map(([title, links]) => <div key={title}><h2 className="mb-3 font-semibold tracking-normal text-foreground">{title}</h2><ul className="grid gap-2">{links.map(([href, label]) => <li key={href}><a href={href} className={quiet}>{label}</a></li>)}</ul></div>)}
      <div className="col-span-full flex flex-col justify-between gap-2 border-t pt-6 sm:flex-row"><span>© 2026 Copilot. All rights reserved.</span><span>Made for SaaS teams</span></div>
    </Container>
  </footer>
);
