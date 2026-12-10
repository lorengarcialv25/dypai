// Screens about ONE app (dominio, servicios, versiones): load the list,
// pick the app from the URL or the last one used, and show the picker.
import * as React from "react";
import { Plus } from "lucide-react";
import { api } from "@/lib/api";
import { navigate, to, type ScreenPath } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { cardClass } from "@/components/ui/card";
import { ErrorAlert } from "@/components/ui/alert";
import { Link } from "./link";
import { AppPicker, Loading, PageHeader, pickApp } from "./page";
import { cn } from "@/lib/utils";

export function AppScope({ screen, params, title, description, children }: {
  screen: ScreenPath; params: string[]; title: string; description: React.ReactNode; children: (app: string) => React.ReactNode;
}) {
  const [apps, setApps] = React.useState<{ app: string }[] | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  React.useEffect(() => { api<{ app: string }[]>("GET", "/v1/apps").then(setApps).catch((e) => e?.status !== 401 && setError(e)); }, []);

  if (error) return <><PageHeader title={title} description={description} /><ErrorAlert error={error} plain="No se han podido cargar tus apps." /></>;
  if (!apps) return <><PageHeader title={title} description={description} /><Loading /></>;
  if (!apps.length) {
    return (
      <>
        <PageHeader title={title} description={description} />
        <div className={cn(cardClass, "card flex flex-col items-center gap-3 px-6 py-12 text-center")}>
          <p className="text-lg font-semibold">Primero, crea una app</p>
          <p className="max-w-sm text-muted-foreground">Esta pantalla es para cada una de tus apps. Todavía no tienes ninguna.</p>
          <Button asChild variant="brand"><Link href={to("apps")}><Plus aria-hidden />Ir a Mis apps</Link></Button>
        </div>
      </>
    );
  }
  const app = pickApp(apps, params[0]);
  return (
    <>
      <PageHeader title={title} description={description}
        actions={<AppPicker apps={apps} value={app} onChange={(a) => navigate(to(screen, a))} />} />
      <React.Fragment key={app}>{children(app)}</React.Fragment>
    </>
  );
}
