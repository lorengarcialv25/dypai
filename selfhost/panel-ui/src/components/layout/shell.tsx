// The frame of every screen: light sidebar (DYPAI web style) on desktop, a
// top bar with a menu (sheet) on mobile.
import * as React from "react";
import { Database, Globe, History, KeyRound, LayoutGrid, LifeBuoy, LogOut, Menu, Moon, Plug, Sun, Truck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { Link } from "./link";
import { to, type ScreenPath } from "@/lib/router";
import { currentTheme, setTheme, type Theme } from "@/lib/theme";
import { cn } from "@/lib/utils";

export const NAV: { group?: string; items: { path: ScreenPath; label: string; Icon: typeof Globe }[] }[] = [
  { items: [
    { path: "apps", label: "Mis apps", Icon: LayoutGrid },
    { path: "conectar", label: "Conectar tu IA", Icon: Plug },
  ] },
  { group: "De cada app", items: [
    { path: "datos", label: "Datos", Icon: Database },
    { path: "dominio", label: "Dominios", Icon: Globe },
    { path: "servicios", label: "Servicios y claves", Icon: KeyRound },
    { path: "versiones", label: "Versiones y copias", Icon: History },
  ] },
  { group: "Más", items: [
    { path: "mudanza", label: "Mudanza desde DYPAI", Icon: Truck },
    { path: "ayuda", label: "Ayuda", Icon: LifeBuoy },
  ] },
];

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("flex items-center gap-2.5", className)}>
      <span className="grid size-8 place-items-center rounded-lg bg-card shadow-crisp">
        <img src="/dypai-logo.svg" alt="" className="size-5" />
      </span>
      <span className="text-lg font-semibold tracking-tight">DYPAI</span>
    </span>
  );
}

function NavList({ active, onPick }: { active: ScreenPath; onPick?: () => void }) {
  return (
    <nav aria-label="Secciones" className="nav flex flex-col gap-5">
      {NAV.map((g, gi) => (
        <div key={gi} className="flex flex-col gap-0.5">
          {g.group ? <p className="px-3 pb-1 text-micro font-medium uppercase tracking-[0.12em] text-muted-foreground">{g.group}</p> : null}
          {g.items.map(({ path, label, Icon }) => {
            const on = path === active;
            return (
              <Link key={path} href={to(path)} onClick={onPick} aria-current={on ? "page" : undefined}
                className={cn(
                  "nav-item flex h-9 items-center gap-2.5 rounded-lg px-3 text-sm font-medium transition-colors",
                  on ? "active bg-brand-accent/10 text-brand-accent-strong" : "text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-foreground",
                )}>
                <Icon className={cn("size-4 shrink-0", on ? "text-brand-accent-strong" : "text-muted-foreground")} aria-hidden />
                <span className="truncate">{label}</span>
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

function UserBox({ user, onLogout }: { user: string; onLogout: () => void }) {
  const [theme, setT] = React.useState<Theme>(currentTheme);
  const flip = () => { const t = theme === "dark" ? "light" : "dark"; setTheme(t); setT(t); };
  return (
    <div className="flex items-center gap-2 border-t border-sidebar-border pt-3">
      <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full bg-brand-accent/10 text-sm font-semibold uppercase text-brand-accent-strong">{(user || "?").slice(0, 1)}</span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{user}</p>
        <p className="text-xs text-muted-foreground">Dueño del servidor</p>
      </div>
      <Tooltip content={theme === "dark" ? "Modo claro" : "Modo oscuro"}>
        <Button variant="ghost" size="icon-sm" onClick={flip} aria-label={theme === "dark" ? "Cambiar a modo claro" : "Cambiar a modo oscuro"}>
          {theme === "dark" ? <Sun aria-hidden /> : <Moon aria-hidden />}
        </Button>
      </Tooltip>
      <Tooltip content="Salir del panel">
        <Button variant="ghost" size="icon-sm" onClick={onLogout} aria-label="Salir" id="logout">
          <LogOut aria-hidden />
        </Button>
      </Tooltip>
    </div>
  );
}

export function Shell({ active, user, onLogout, children }: { active: ScreenPath; user: string; onLogout: () => void; children: React.ReactNode }) {
  const [menu, setMenu] = React.useState(false);
  return (
    <div className="min-h-screen bg-background lg:grid lg:grid-cols-[16rem_minmax(0,1fr)]">
      {/* Desktop sidebar: full height, its content stays in view */}
      <aside className="hidden border-r border-sidebar-border bg-sidebar text-sidebar-foreground lg:block">
        <div className="sticky top-0 flex h-screen flex-col px-3 py-4">
          <Link href={to("apps")} className="mb-6 rounded-lg px-2 py-1"><Logo /></Link>
          <div className="flex-1 overflow-y-auto"><NavList active={active} /></div>
          <UserBox user={user} onLogout={onLogout} />
        </div>
      </aside>

      {/* Mobile top bar + menu */}
      <header className="top sticky top-0 z-20 flex h-14 items-center justify-between border-b bg-background/90 px-4 backdrop-blur lg:hidden">
        <Link href={to("apps")}><Logo /></Link>
        <Button variant="outline" size="sm" onClick={() => setMenu(true)} aria-label="Abrir el menú" aria-expanded={menu}>
          <Menu aria-hidden /> Menú
        </Button>
      </header>
      <Dialog open={menu} onOpenChange={setMenu} variant="sheet" aria-label="Menú">
        <div className="flex h-full flex-col px-3 py-4">
          <div className="mb-6 px-2"><Logo /></div>
          <div className="flex-1 overflow-y-auto"><NavList active={active} onPick={() => setMenu(false)} /></div>
          <UserBox user={user} onLogout={() => { setMenu(false); onLogout(); }} />
        </div>
      </Dialog>

      <main id="content" className="content mx-auto w-full max-w-5xl px-4 py-6 sm:px-8 sm:py-10">{children}</main>
    </div>
  );
}
