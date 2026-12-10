// «Mudanza desde DYPAI»: bring an app from DYPAI cloud with a move code,
// with its progress stage by stage (the server reports the stage).
import * as React from "react";
import { ExternalLink, Truck } from "lucide-react";
import { api, type ImportJob } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { CardContent, CardDescription, CardHeader, CardTitle, Card, cardClass } from "@/components/ui/card";
import { Field } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/badge";
import { Alert, ErrorAlert } from "@/components/ui/alert";
import { Step, Steps, Stepper, type StageState } from "@/components/ui/steps";
import { PageHeader } from "@/components/layout/page";
import { cn } from "@/lib/utils";

const STAGES: [string, string][] = [
  ["download", "Descargar la app de DYPAI"],
  ["verify", "Comprobar el fichero"],
  ["database", "Copiar los datos"],
  ["register", "Poner la app en marcha"],
];

function Progress({ job }: { job: ImportJob }) {
  const idx = job.state === "done" ? STAGES.length : Math.max(0, STAGES.findIndex(([k]) => k === job.step));
  const stages = STAGES.map(([, label], i) => {
    const state: StageState = i < idx ? "done" : i === idx ? (job.state === "failed" ? "failed" : "running") : "todo";
    const badge = state === "done" ? <StatusBadge kind="ok">Hecho</StatusBadge> : state === "running" ? <StatusBadge kind="busy">En curso…</StatusBadge>
      : state === "failed" ? <StatusBadge kind="bad">Ha fallado</StatusBadge> : <StatusBadge kind="todo">Pendiente</StatusBadge>;
    return { label: <span className="inline-flex flex-wrap items-center gap-2">{label}{badge}</span>, state };
  });
  return <Stepper orientation="vertical" stages={stages} label="Progreso de la mudanza" />;
}

export function MoveScreen() {
  const [code, setCode] = React.useState("");
  const [job, setJob] = React.useState<ImportJob | null>(null);
  const [msg, setMsg] = React.useState<React.ReactNode>(null);
  const [busy, setBusy] = React.useState(false);
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined);
  React.useEffect(() => () => clearTimeout(timer.current), []);

  const watch = (id: string) => {
    const tick = async () => {
      try {
        const j = await api<ImportJob>("GET", `/v1/import-cloud/${id}`);
        setJob(j);
        if (j.state === "running") timer.current = setTimeout(tick, 2000); else setBusy(false);
      } catch (e: any) {
        if (e?.status === 401) return;
        setMsg(<ErrorAlert error={e} plain="No se puede ver el progreso. Si el servidor se ha reiniciado, vuelve a empezar con el mismo código." />);
        setBusy(false);
      }
    };
    tick();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const v = code.trim();
    if (!/^dypai-move-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v)) {
      setMsg(<StatusBadge kind="warn">Eso no parece un código de mudanza. Empieza por «dypai-move-»: cópialo otra vez de DYPAI.</StatusBadge>);
      return;
    }
    clearTimeout(timer.current);
    setBusy(true); setMsg(null); setJob(null);
    try {
      const j = await api<{ id: string }>("POST", "/v1/import-cloud", { code: v });
      setCode("");
      watch(j.id);
    } catch (ex: any) {
      setMsg(<ErrorAlert error={ex} plain={ex?.status === 409 ? "Ya hay otra mudanza en marcha. Espera a que termine." : "No se ha podido empezar la mudanza."} />);
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader title="Mudanza desde DYPAI" description="Trae a tu servidor una app que tienes en DYPAI cloud: datos, usuarios (siguen entrando con su contraseña), claves, archivos y la web." />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <form className={cn(cardClass, "card")} onSubmit={submit} noValidate>
          <CardHeader>
            <CardTitle>Empezar una mudanza</CardTitle>
            <CardDescription>Tu app sigue funcionando en la nube mientras tanto.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <Steps>
              <Step>En DYPAI, entra en tu app, ve a <strong>«Llevarte tu app»</strong> y pulsa <strong>«Preparar mudanza»</strong>.</Step>
              <Step>En unos minutos te sale un <strong>código de mudanza</strong> (empieza por dypai-move-). Vale 7 días: trátalo como una contraseña.</Step>
              <Step>
                <p>Pégalo aquí:</p>
                <Field label="Código de mudanza" htmlFor="move-code">
                  <Input id="move-code" type="password" autoComplete="off" spellCheck={false} placeholder="dypai-move-…" value={code} onChange={(e) => setCode(e.target.value)} />
                </Field>
              </Step>
            </Steps>
            {msg}
            <Button type="submit" variant="brand" disabled={busy}><Truck aria-hidden />Empezar la mudanza</Button>
          </CardContent>
        </form>

        <Card className="self-start">
          <CardHeader>
            <CardTitle>Progreso</CardTitle>
            <CardDescription>{job ? "Se actualiza solo cada pocos segundos." : "Aparecerá aquí cuando empieces."}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Progress job={job || { id: "", state: "running", step: "__none__" }} />
            {job?.state === "done" ? (
              <Alert kind="ok" title={`Tu app «${job.app}» ya está en tu servidor`}>
                <p>Pruébala: <a href={job.web} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1">{job.web}<ExternalLink className="size-3.5" aria-hidden /></a></p>
                <p className="mt-1 text-xs">El día del cambio, prepara otra mudanza, pega aquí el código nuevo y justo después apunta tu dominio a este servidor.</p>
              </Alert>
            ) : null}
            {job?.state === "failed" ? <ErrorAlert error={new Error(job.error || "")} plain="La mudanza no se ha completado. Tu servidor no ha cambiado." /> : null}
            {job?.log?.length ? (
              <details className="text-sm">
                <summary className="cursor-pointer text-muted-foreground">Ver el detalle</summary>
                <pre className="code mt-2 max-h-72 overflow-auto rounded-lg bg-code p-3 font-mono text-xs text-code-foreground">{job.log.join("\n")}</pre>
              </details>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
