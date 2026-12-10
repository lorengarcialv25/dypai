// «Mis apps»: one card per app (status, address, size, last version) and
// «Crear app» (create-app.tsx).
import * as React from "react";
import { ExternalLink, Globe, History, KeyRound, Plus, RefreshCw } from "lucide-react";
import { api, type PanelApp } from "@/lib/api";
import { humanBytes, relativeDate } from "@/lib/format";
import { to } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { cardClass } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { ErrorAlert } from "@/components/ui/alert";
import { Mono } from "@/components/ui/copy";
import { Tooltip } from "@/components/ui/tooltip";
import { Link } from "@/components/layout/link";
import { Loading, PageHeader } from "@/components/layout/page";
import { cn } from "@/lib/utils";
import { CreateAppDialog } from "./create-app";

const host = (url: string) => url.replace(/^https?:\/\//, "");

function AppCard({ a }: { a: PanelApp }) {
  const ok = a.status === "ok";
  return (
    <article className={cn(cardClass, "card app-card flex flex-col")}>
      <div className="flex items-start gap-3.5 p-5">
        <span aria-hidden className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand-accent/10 text-lg font-semibold uppercase text-brand-accent-strong">
          {a.app.slice(0, 1)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <h3 className="truncate text-xl font-semibold tracking-tight">{a.app}</h3>
            {ok ? <StatusBadge kind="ok">Funciona</StatusBadge> : <StatusBadge kind="bad">No responde</StatusBadge>}
          </div>
          <a href={a.web} target="_blank" rel="noopener noreferrer" className="mt-0.5 inline-flex max-w-full items-center gap-1 text-sm text-brand-accent hover:underline">
            <span className="truncate">{host(a.web)}</span><ExternalLink className="size-3.5 shrink-0" aria-hidden />
          </a>
          {(a.own_webs || []).map((u) => (
            <a key={u} href={u} target="_blank" rel="noopener noreferrer" className="mt-0.5 flex max-w-full items-center gap-1 text-sm text-brand-accent hover:underline">
              <Globe className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{host(u)}</span>
              <span className="shrink-0 text-xs text-muted-foreground no-underline">(tu dominio)</span>
            </a>
          ))}
        </div>
      </div>

      <dl className="facts mx-5 grid grid-cols-2 gap-3 rounded-lg bg-muted/60 px-4 py-3 text-sm">
        <div>
          <dt className="text-xs text-muted-foreground">Tamaño</dt>
          <dd className="mt-0.5 font-medium">{humanBytes(a.db_bytes)} <span className="font-normal text-muted-foreground">datos</span> · {humanBytes(a.files_bytes)} <span className="font-normal text-muted-foreground">archivos</span></dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Última versión</dt>
          <dd className="mt-0.5 font-medium">
            {a.version ? <>Nº {a.version} <span className="font-normal text-muted-foreground">· {relativeDate(a.version_at)}</span></> : <span className="font-normal text-muted-foreground">Ninguna todavía</span>}
          </dd>
        </div>
      </dl>

      {!ok ? (
        <p className="mx-5 mt-3 text-sm text-muted-foreground">
          Si sigue así unos minutos, pídele a tu Claude que lo mire, o en el servidor: <Mono>./dypai status</Mono>
        </p>
      ) : null}

      <div className="mt-auto grid grid-cols-2 gap-1.5 p-4 sm:flex sm:flex-wrap sm:items-center">
        <Button asChild variant="outline" size="sm">
          <a href={a.web} target="_blank" rel="noopener noreferrer"><ExternalLink aria-hidden />Abrir web</a>
        </Button>
        <Button asChild variant="ghost" size="sm"><Link href={to("dominio", a.app)}><Globe aria-hidden />Dominio</Link></Button>
        <Button asChild variant="ghost" size="sm"><Link href={to("servicios", a.app)}><KeyRound aria-hidden />Servicios</Link></Button>
        <Button asChild variant="ghost" size="sm"><Link href={to("versiones", a.app)}><History aria-hidden />Versiones</Link></Button>
      </div>
    </article>
  );
}

function EmptyApps({ onCreate }: { onCreate: () => void }) {
  return (
    <div className={cn(cardClass, "card empty flex flex-col items-center px-6 py-14 text-center")}>
      <svg aria-hidden viewBox="0 0 160 120" className="mb-6 h-28 w-auto text-brand-accent">
        <rect x="18" y="20" width="124" height="84" rx="12" className="fill-muted stroke-border" strokeWidth="1.5" />
        <rect x="18" y="20" width="124" height="18" rx="12" className="fill-card stroke-border" strokeWidth="1.5" />
        <circle cx="31" cy="29" r="3" className="fill-border" /><circle cx="41" cy="29" r="3" className="fill-border" /><circle cx="51" cy="29" r="3" className="fill-border" />
        <rect x="32" y="50" width="44" height="40" rx="8" className="fill-card stroke-border" strokeWidth="1.5" />
        <rect x="84" y="50" width="44" height="17" rx="5" className="fill-card stroke-border" strokeWidth="1.5" />
        <rect x="84" y="73" width="44" height="17" rx="5" className="fill-card stroke-border" strokeWidth="1.5" />
        <circle cx="128" cy="24" r="16" fill="currentColor" />
        <path d="M128 17v14M121 24h14" stroke="white" strokeWidth="2.5" strokeLinecap="round" />
        <path d="M42 70h24M42 78h16" className="stroke-border" strokeWidth="3" strokeLinecap="round" />
      </svg>
      <h2 className="text-xl font-semibold tracking-tight">Todavía no tienes apps</h2>
      <p className="mt-2 max-w-md text-base text-muted-foreground">
        Crea la primera en unos segundos. Después, tu Claude la convierte en lo que necesites: reservas, una tienda, una lista de clientes…
      </p>
      <Button variant="brand" size="lg" className="mt-6" onClick={onCreate} id="create-first-app">
        <Plus aria-hidden /> Crear tu primera app
      </Button>
    </div>
  );
}

export function AppsScreen() {
  const [apps, setApps] = React.useState<PanelApp[] | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [creating, setCreating] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);

  const reload = React.useCallback(async () => {
    setRefreshing(true);
    try { setApps(await api<PanelApp[]>("GET", "/panel/api/apps")); setError(null); }
    catch (e: any) { if (e?.status !== 401) setError(e); }
    finally { setRefreshing(false); }
  }, []);
  React.useEffect(() => { reload(); }, [reload]);

  const empty = apps !== null && apps.length === 0;
  return (
    <>
      <PageHeader
        title="Mis apps"
        description="Las apps que viven en tu servidor. Ábrelas, conecta tu dominio o mira sus versiones."
        actions={empty ? null : (
          <>
            <Tooltip content="Volver a mirar cómo están">
              <Button variant="ghost" size="icon" onClick={reload} aria-label="Actualizar" disabled={refreshing}>
                <RefreshCw className={refreshing ? "animate-spin" : undefined} aria-hidden />
              </Button>
            </Tooltip>
            <Button variant="brand" onClick={() => setCreating(true)} id="create-app"><Plus aria-hidden /> Crear app</Button>
          </>
        )}
      />
      <div id="apps-list">
        {error ? <ErrorAlert error={error} plain="No se han podido cargar tus apps." />
          : apps === null ? <Loading text="Mirando tus apps…" />
          : empty ? <EmptyApps onCreate={() => setCreating(true)} />
          : <div className="grid gap-4 md:grid-cols-2">{apps.map((a) => <AppCard key={a.app} a={a} />)}</div>}
      </div>
      <CreateAppDialog open={creating} existing={(apps || []).map((a) => a.app)} onClose={() => setCreating(false)} onCreated={reload} />
    </>
  );
}
