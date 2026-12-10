// Page header (h1 + what the screen is for), the app picker and loading/empty states.
import * as React from "react";
import { Loader2 } from "lucide-react";
import { NativeSelect } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { PanelApp } from "@/lib/api";

export function PageHeader({ title, description, actions }: { title: string; description?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <header className="mb-6 flex flex-col gap-4 sm:mb-8 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0 space-y-1.5">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description ? <p className="max-w-2xl text-base text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export function Loading({ text = "Cargando…", className }: { text?: string; className?: string }) {
  return (
    <p className={cn("flex items-center gap-2 py-6 text-sm text-muted-foreground", className)} role="status">
      <Loader2 className="size-4 animate-spin" aria-hidden /> {text}
    </p>
  );
}

const LAST = "dypai-app";
export function pickApp(apps: { app: string }[], wanted?: string): string {
  const names = apps.map((a) => a.app);
  if (wanted && names.includes(wanted)) return wanted;
  const last = localStorage.getItem(LAST);
  return last && names.includes(last) ? last : names[0];
}

/** «App: [tienda ▾]», remembering the last one chosen. */
export function AppPicker({ apps, value, onChange }: { apps: Pick<PanelApp, "app">[]; value: string; onChange: (app: string) => void }) {
  return (
    <label className="flex items-center gap-2 text-sm text-muted-foreground">
      <span>App</span>
      <NativeSelect id="app-picker" className="h-9 w-auto min-w-[10rem] text-sm font-medium" value={value}
        onChange={(e) => { localStorage.setItem(LAST, e.target.value); onChange(e.target.value); }}>
        {apps.map((a) => <option key={a.app} value={a.app}>{a.app}</option>)}
      </NativeSelect>
    </label>
  );
}

/** Section title inside a page (h2) with an optional line under it. */
export function Section({ title, description, children, className, actions }: {
  title: string; description?: React.ReactNode; children: React.ReactNode; className?: string; actions?: React.ReactNode;
}) {
  return (
    <section className={cn("space-y-4", className)}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
          {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}
