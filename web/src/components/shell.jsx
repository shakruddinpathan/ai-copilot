// The signed-in panel: sidebar (a drawer on phones), top bar with theme and account menu, and the current page.
import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router";
import { ChevronDown, Globe, LogOut, Menu } from "lucide-react";
import { Logo } from "@/components/logo";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { PAGE_GROUPS, PAGES } from "@/lib/pages";
import { cn } from "@/lib/utils";

const item = "flex h-8.5 items-center gap-2.5 rounded-md px-2 text-sm text-sidebar-foreground outline-none hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4 [&_svg]:shrink-0";

function SidebarBody() {
  return (
    <div className="flex h-full flex-col overflow-y-auto p-2">
      <a href="/" className="mb-2 flex items-center gap-2.5 rounded-md p-2 outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring">
        <Logo /><span className="grid text-sm leading-tight font-semibold">Copilot<span className="text-xs font-normal text-muted-foreground">Admin panel</span></span>
      </a>
      <nav aria-label="Admin sections" className="grid gap-3">
        {PAGE_GROUPS.map((g) => (
          <div key={g.label} className="grid gap-0.5">
            <div className="flex h-8 items-center px-2 text-xs font-medium text-muted-foreground">{g.label}</div>
            {g.pages.map(({ id, label, icon: Icon }) => (
              <NavLink key={id} to={`/${id}`} className={({ isActive }) => cn(item, isActive && "bg-sidebar-accent font-medium text-sidebar-accent-foreground")}><Icon aria-hidden="true" />{label}</NavLink>
            ))}
          </div>
        ))}
      </nav>
      <div className="mt-auto border-t border-sidebar-border pt-2"><a className={item} href="/test.html" target="_blank" rel="noopener"><Globe aria-hidden="true" />Test website</a></div>
    </div>
  );
}

function AccountMenu({ admin, onLogout }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="h-9 gap-1.5 px-1.5 text-muted-foreground" aria-label="Account menu">
          <span className="grid size-7 place-items-center rounded-lg border bg-secondary text-xs font-semibold text-foreground" aria-hidden="true">{(admin?.name || admin?.email || "?").trim()[0].toUpperCase()}</span>
          <ChevronDown className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel>Signed in as<span className="block truncate font-normal text-muted-foreground">{admin?.email}</span></DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onLogout}><LogOut />Log out</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Shell({ me, onLogout }) {
  const { pathname } = useLocation();
  const page = PAGES.find((p) => p.id === pathname.split("/")[1]) || PAGES[0];
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => { setNavOpen(false); document.title = `${page.label} · Copilot Admin`; }, [pathname, page.label]);
  return (
    <div className="min-h-svh md:grid md:grid-cols-[16rem_minmax(0,1fr)]">
      <aside aria-label="Sidebar" className="sticky top-0 hidden h-svh border-r border-sidebar-border bg-sidebar md:block"><SidebarBody /></aside>
      <div className="flex min-w-0 flex-col">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b bg-background/85 px-4 backdrop-blur-md md:px-8">
          <Sheet open={navOpen} onOpenChange={setNavOpen}>
            <SheetTrigger asChild><Button variant="ghost" size="icon" className="-ml-2 md:hidden" aria-label="Open navigation"><Menu /></Button></SheetTrigger>
            <SheetContent><SheetTitle className="sr-only">Navigation</SheetTitle><SidebarBody /></SheetContent>
          </Sheet>
          <div className="flex min-w-0 items-center gap-2 text-sm">
            <span className="truncate text-muted-foreground">{me.tenant.name}</span><span className="text-border" aria-hidden="true">/</span><span className="whitespace-nowrap">{page.label}</span>
          </div>
          <div className="ml-auto flex items-center gap-1"><ThemeToggle /><AccountMenu admin={me.admin} onLogout={onLogout} /></div>
        </header>
        <main className="mx-auto w-full max-w-[1400px] px-4 py-6 md:px-8 md:py-8"><Outlet context={me} /></main>
      </div>
    </div>
  );
}
