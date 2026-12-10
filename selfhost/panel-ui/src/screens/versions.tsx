// «Versiones y copias»: the app's versions as a timeline (go back to one)
// and how to make backups of the whole server.
import * as React from "react";
import { DatabaseBackup, History, RotateCcw } from "lucide-react";
import { api, appPath, type Version } from "@/lib/api";
import { humanBytes, humanDate, relativeDate } from "@/lib/format";
import type { ScreenProps } from "@/App";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { ErrorAlert } from "@/components/ui/alert";
import { CodeBlock } from "@/components/ui/copy";
import { Step, Steps } from "@/components/ui/steps";
import { confirm } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { AppScope } from "@/components/layout/app-scope";
import { Loading } from "@/components/layout/page";
import { cn } from "@/lib/utils";

function Timeline({ app }: { app: string }) {
  const [versions, setVersions] = React.useState<Version[] | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [busy, setBusy] = React.useState<number | null>(null);
  const reload = React.useCallback(async () => {
    try { setVersions(await api<Version[]>("GET", `${appPath(app)}/versions`)); }
    catch (e: any) { if (e?.status !== 401) setError(e); }
  }, [app]);
  React.useEffect(() => { reload(); }, [reload]);

  const restore = async (v: Version) => {
    const yes = await confirm({
      title: `¿Volver a la versión ${v.n}?`,
      text: [`La app ${app} volverá a funcionar como en la versión ${v.n} (${humanDate(v.created_at)}).`, "Se guarda como una versión nueva: podrás volver a la de ahora si quieres. Los datos no se tocan."],
      yes: `Sí, volver a la ${v.n}`,
    });
    if (!yes) return;
    setBusy(v.n);
    try {
      const r = await api<{ version: number }>("POST", `${appPath(app)}/restore`, { n: v.n });
      toast(`Hecho: ahora es la versión ${r.version}`);
      reload();
    } catch (e) { setError(e); }
    finally { setBusy(null); }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Versiones de {app}</CardTitle>
        <CardDescription>Cada vez que tu IA cambia la app se guarda una versión. Volver a una cambia cómo funciona la app; los datos (clientes, pedidos…) no se tocan.</CardDescription>
      </CardHeader>
      <CardContent>
        {error ? <ErrorAlert error={error} plain="No se ha podido hacer. No se ha cambiado nada." /> : null}
        {!versions ? <Loading /> : !versions.length ? (
          <div className="flex items-center gap-3 rounded-lg bg-muted/60 px-4 py-4 text-sm text-muted-foreground">
            <History className="size-4 shrink-0" aria-hidden /> Todavía no hay versiones. Se guarda una cada vez que tu IA cambia la app.
          </div>
        ) : (
          <ol className="timeline relative" aria-label="Versiones, de la más nueva a la más antigua">
            {versions.map((v, i) => {
              const current = i === 0;
              return (
                <li key={v.n} className="relative flex gap-4 pb-6 last:pb-0">
                  {i < versions.length - 1 ? <span aria-hidden className="absolute left-[15px] top-9 h-[calc(100%-2.25rem)] w-px bg-border" /> : null}
                  <span aria-hidden className={cn("grid size-8 shrink-0 place-items-center rounded-full text-xs font-semibold",
                    current ? "bg-btn-brand text-btn-brand-ink" : "bg-card text-muted-foreground ring-1 ring-inset ring-border")}>{v.n}</span>
                  <div className="flex min-w-0 flex-1 flex-col gap-2 rounded-lg pt-1 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <p className="font-medium text-foreground">{v.message || "Cambio sin descripción"}</p>
                      <p className="mt-0.5 text-sm text-muted-foreground">
                        Versión {v.n} · <time dateTime={v.created_at} title={humanDate(v.created_at)}>{relativeDate(v.created_at)}</time> · {humanBytes(Number(v.size_bytes))}
                      </p>
                    </div>
                    {current ? <StatusBadge kind="ok" className="self-start">La actual</StatusBadge> : (
                      <Button variant="outline" size="sm" className="self-start" disabled={busy !== null} onClick={() => restore(v)}>
                        <RotateCcw aria-hidden />Volver a esta
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}

function Backups() {
  return (
    <Card>
      <CardHeader className="flex-row items-start gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted"><DatabaseBackup className="size-4" aria-hidden /></span>
        <div className="space-y-1">
          <CardTitle>Copias de seguridad</CardTitle>
          <CardDescription>La copia guarda todo el servidor: los datos de todas las apps, los usuarios, los archivos y las claves. Por seguridad se hace en el servidor; este panel no puede descargarla.</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <Steps>
          <Step title="Entra en el servidor y ve a la carpeta de DYPAI"><CodeBlock text="cd /opt/dypai/selfhost" /></Step>
          <Step title="Haz una copia ahora">
            <CodeBlock text="./dypai backup" />
            <p className="text-sm text-muted-foreground">Queda en la carpeta backups/. Guárdala como una contraseña: lleva las llaves de todo.</p>
          </Step>
          <Step title="O deja una copia diaria automática (a las 3:30)"><CodeBlock text="./dypai backup schedule 03:30" /></Step>
        </Steps>
        <p className="text-sm text-muted-foreground">Para guardarlas también fuera del servidor, mira «Copias de seguridad» en el README, o pídeselo a tu Claude: «ayúdame a programar copias diarias de mi servidor».</p>
      </CardContent>
    </Card>
  );
}

export function VersionsScreen({ params }: ScreenProps) {
  return (
    <div className="space-y-6">
      <AppScope screen="versiones" params={params} title="Versiones y copias"
        description="Vuelve a cómo estaba tu app antes de un cambio, y guarda copias de todo tu servidor.">
        {(app) => <Timeline app={app} />}
      </AppScope>
      <Backups />
    </div>
  );
}
