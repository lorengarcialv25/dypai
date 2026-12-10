// «Dominios»: put an app on the person's own domain (mitienda.com), step by
// step and in plain words: the domain → where they bought it → the records
// to create (and the old ones to delete) → «Comprobar». The server keeps the
// domain pending, and serves nothing for it, until it points here.
import * as React from "react";
import { ArrowLeft, ArrowRight, ExternalLink, Globe, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { api, appPath } from "@/lib/api";
import { PROVIDERS } from "@/lib/domain-providers";
import type { ScreenProps } from "@/App";
import { Button } from "@/components/ui/button";
import { Card, CardContent, cardClass } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { Field } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Alert, ErrorAlert } from "@/components/ui/alert";
import { CopyButton, Mono } from "@/components/ui/copy";
import { Step, Steps, Stepper, type StageState } from "@/components/ui/steps";
import { confirm } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { AppScope } from "@/components/layout/app-scope";
import { Loading } from "@/components/layout/page";
import { cn } from "@/lib/utils";

interface Check { host: string; verdict: string; message: string; https_ready?: boolean; now?: { cname?: string; a?: string[]; aaaa?: string[] }; cloud?: boolean; remove?: { type: string; value: string }[] }
interface Dom { host: string; main: boolean; status: string; redirects_to?: string | null; url: string; record: { type: string; name: string }; last_check?: Check | null }
interface DomainsData { web: string; main?: string; domains: Dom[]; server?: { ipv4?: string }; checks?: Check[]; activated?: string[]; warning?: string }

/** The cleaning the server does (domains-core.ts), for the preview only. */
function cleanDomain(v: string) {
  return String(v || "").trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^\/+/, "").split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/\.+$/, "");
}
const isApexLike = (d: string) => d.split(".").length === 2 || (/\.(com|org|nom|gob|edu|co)\.[a-z]{2}$/.test(d) && d.split(".").length === 3);
const siblingOf = (d: string) => (d.startsWith("www.") ? d.slice(4) : isApexLike(d) ? `www.${d}` : null);

/** "**bold** text" with {IP} filled in → nodes. */
const rich = (text: string, ip: string) =>
  text.replace(/\{IP\}/g, ip).split(/\*\*/).map((part, i) => (i % 2 ? <strong key={i} className="font-semibold text-foreground">{part}</strong> : part));

function stateBadge(d: Dom) {
  if (d.status === "active") return <StatusBadge kind="ok">{d.redirects_to ? "Activo: lleva a la principal" : "Activo"}</StatusBadge>;
  const v = d.last_check?.verdict;
  if (v === "elsewhere" || v === "mixed") return <StatusBadge kind="warn">Apunta a otro sitio</StatusBadge>;
  return <StatusBadge kind="todo">Esperando a que apunte aquí</StatusBadge>;
}

function nowLine(d: Dom, ip: string): React.ReactNode {
  const c = d.last_check;
  if (!c || !c.now) return null;
  const where = [c.now.cname, ...(c.now.a || []), ...(c.now.aaaa || [])].filter(Boolean);
  if (!where.length) return <li key={d.host}><strong>{d.host}</strong>: todavía no apunta a ningún sitio. Tiene que apuntar a <strong>{ip}</strong>.</li>;
  if (c.verdict === "ok") return <li key={d.host}><strong>{d.host}</strong> ya apunta a tu servidor.</li>;
  return <li key={d.host}>Ahora <strong>{d.host}</strong> apunta a <strong>{where.join(", ")}</strong>{c.cloud ? " (la nube de DYPAI)" : ""}. Tiene que apuntar a <strong>{ip}</strong>.</li>;
}

function RecordsTable({ domains, ip }: { domains: Dom[]; ip: string }) {
  const cols = "sm:grid sm:grid-cols-[4rem_minmax(0,1fr)_minmax(0,1.3fr)_minmax(0,1fr)] sm:items-center sm:gap-4";
  return (
    <div className="records overflow-hidden rounded-lg ring-1 ring-inset ring-border" role="table" aria-label="Registros que tienes que crear">
      <div role="row" className={cn("hidden bg-muted/60 px-4 py-2.5 text-xs font-medium text-muted-foreground", cols)}>
        <span role="columnheader">Tipo</span><span role="columnheader">Nombre (o Host)</span><span role="columnheader">Valor (o Apunta a)</span><span role="columnheader">Para</span>
      </div>
      <div className="divide-y">
        {domains.map((d) => (
          <div role="row" key={d.host} className={cn("grid grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 px-4 py-3 text-sm", cols)}>
            <span className="text-xs text-muted-foreground sm:hidden">Tipo</span>
            <span role="cell" className="font-semibold">{d.record.type}</span>
            <span className="text-xs text-muted-foreground sm:hidden">Nombre (o Host)</span>
            <span role="cell" className="flex items-center gap-1.5"><Mono className="whitespace-nowrap break-normal text-base">{d.record.name}</Mono><CopyButton text={d.record.name} size="xs" variant="ghost" aria-label={`Copiar ${d.record.name}`} /></span>
            <span className="text-xs text-muted-foreground sm:hidden">Valor (o Apunta a)</span>
            <span role="cell" className="flex items-center gap-1.5"><Mono className="whitespace-nowrap break-normal text-base">{ip}</Mono><CopyButton text={ip} size="xs" variant="ghost" aria-label="Copiar la IP" /></span>
            <span className="text-xs text-muted-foreground sm:hidden">Para</span>
            <span role="cell" className="truncate text-muted-foreground">{d.host}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function CheckResult({ r }: { r: DomainsData }) {
  const main = r.domains.find((d) => d.main && d.status === "active");
  return (
    <div id="check-result" className="space-y-3">
      {main ? (
        <Alert kind="ok" title="¡Listo! Tu web ya funciona en tu dominio">
          <a className="big-link inline-flex items-center gap-1.5 text-lg font-semibold" href={main.url} target="_blank" rel="noopener noreferrer">{main.url}<ExternalLink className="size-4" aria-hidden /></a>
        </Alert>
      ) : null}
      <ul className="space-y-2">
        {(r.checks || []).map((c) => (
          <li key={c.host} className="flex flex-col items-start gap-1.5">
            <StatusBadge kind={c.verdict === "ok" ? "ok" : c.verdict === "waiting" || c.verdict === "no_answer" ? "busy" : "warn"} className="whitespace-normal">{c.message}</StatusBadge>
            {c.verdict === "ok" && c.https_ready === false ? <p className="text-sm text-muted-foreground">El candado de seguridad (HTTPS) tarda hasta un minuto en estar listo. Si no abre, espera un poco y recarga.</p> : null}
          </li>
        ))}
      </ul>
      {!main && (r.checks || []).some((c) => c.verdict === "waiting")
        ? <p className="text-sm text-muted-foreground">No hace falta que te quedes aquí: tu servidor lo vuelve a comprobar solo cada pocos minutos y lo activa en cuanto apunte bien.</p> : null}
      {r.warning ? <StatusBadge kind="warn" className="whitespace-normal">{r.warning}</StatusBadge> : null}
    </div>
  );
}

const STEP_NAMES = ["Tu dominio", "Dónde lo compraste", "Qué poner", "Comprobar"];

/** The 4-step wizard. `start` resumes a pending domain at step 2. */
function Wizard({ app, start, onDone }: { app: string; start: { domain: string; data: DomainsData } | null; onDone: () => void }) {
  const [step, setStep] = React.useState(start ? 2 : 1);
  const [domain, setDomain] = React.useState(start?.domain || "");
  const [typed, setTyped] = React.useState("");
  const [main, setMain] = React.useState<string | null>(null);
  const [provider, setProvider] = React.useState<string | null>(null);
  const [data, setData] = React.useState<DomainsData | null>(start?.data || null);
  const [msg, setMsg] = React.useState<React.ReactNode>(null);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<React.ReactNode>(null);
  const box = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => { box.current?.querySelector<HTMLElement>("input, button.provider")?.focus(); }, [step]);

  const ip = data?.server?.ipv4 || "(la IP de tu servidor)";
  const group = () => {
    if (!data) return [];
    const sib = siblingOf(domain);
    return data.domains.filter((d) => d.host === domain || d.host === sib || d.redirects_to === domain);
  };

  const runCheck = async () => {
    setResult(<Loading text="Preguntando a Internet adónde apunta tu dominio…" />);
    try {
      const r = await api<DomainsData>("POST", `${appPath(app)}/domains/check`, { domain });
      setData(r);
      setResult(<CheckResult r={r} />);
      if (r.activated?.length) toast("Tu dominio ya funciona");
    } catch (ex) { setResult(<ErrorAlert error={ex} plain="No se ha podido comprobar. Vuelve a intentarlo en un momento." />); }
  };

  const stages = STEP_NAMES.map((label, i) => ({ label, state: (i + 1 === step ? "current" : i + 1 < step ? "done" : "todo") as StageState }));
  let body: React.ReactNode;

  if (step === 1) {
    const d = cleanDomain(typed);
    const sib = d && d.includes(".") ? siblingOf(d) : null;
    const submit = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!d) { setMsg(<StatusBadge kind="warn">Escribe tu dominio, por ejemplo mitienda.com.</StatusBadge>); return; }
      const m = main && main !== d ? (main.startsWith("www.") ? "www" : "apex") : undefined;
      setBusy(true);
      setMsg(<Loading text="Mirando tu dominio en Internet…" className="py-0" />);
      try {
        const r = await api<DomainsData>("POST", `${appPath(app)}/domains`, { domain: typed, main: m });
        setDomain(r.main || d); setData(r); setMsg(null); setStep(2);
      } catch (ex) { setMsg(<ErrorAlert error={ex} />); }
      finally { setBusy(false); }
    };
    body = (
      <form onSubmit={submit} noValidate className="space-y-5">
        <div className="space-y-1.5">
          <h2 className="text-xl font-semibold tracking-tight">¿Cuál es tu dominio?</h2>
          <p className="text-muted-foreground">El nombre que compraste para tu web, por ejemplo <strong className="text-foreground">mitienda.com</strong>. Si lo pegas con <Mono>https://</Mono> o con barras, no pasa nada: lo limpiamos.</p>
        </div>
        <Field label="Tu dominio" htmlFor="domain-input">
          <Input id="domain-input" autoComplete="off" spellCheck={false} inputMode="url" placeholder="mitienda.com" className="h-12 text-lg"
            value={typed} onChange={(e) => { setTyped(e.target.value); setMain(null); setMsg(null); }} />
        </Field>
        <div id="domain-preview">
          {d && d.includes(".") ? <p className="text-sm text-muted-foreground">Vamos a usar: <strong className="text-foreground">{d}</strong>{sib ? <> y <strong className="text-foreground">{sib}</strong></> : null}</p> : null}
        </div>
        {sib ? (
          <fieldset className="choice space-y-2">
            <legend className="mb-2 text-sm font-medium">¿Con qué dirección quieres que se vea tu web?</legend>
            {[[d, "La que has escrito"], [sib, ""]].map(([host, label]) => (
              <label key={host} className={cn("radio flex cursor-pointer items-center gap-3 rounded-lg px-4 py-3 ring-1 ring-inset transition-colors",
                (main || d) === host ? "bg-brand-accent/[0.06] ring-brand-accent/50" : "ring-border hover:bg-muted/60")}>
                <input type="radio" name="main" value={host} checked={(main || d) === host} onChange={() => setMain(host)} className="size-4 accent-[hsl(var(--brand-accent))]" />
                <span className="font-medium">{host}</span>
                {label ? <span className="text-sm text-muted-foreground">{label}</span> : null}
              </label>
            ))}
            <p className="text-sm text-muted-foreground">La otra llevará a esta automáticamente.</p>
          </fieldset>
        ) : null}
        {msg}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="brand" disabled={busy}>Siguiente <ArrowRight aria-hidden /></Button>
          <Button variant="ghost" onClick={onDone}>Cancelar</Button>
        </div>
      </form>
    );
  } else if (step === 2) {
    body = (
      <div className="space-y-5">
        <div className="space-y-1.5">
          <h2 className="text-xl font-semibold tracking-tight">¿Dónde compraste tu dominio?</h2>
          <p className="text-muted-foreground">Elige la empresa y te diremos exactamente dónde tocar.</p>
        </div>
        <div className="providers grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3" role="list">
          {PROVIDERS.map((p) => (
            <button key={p.id} type="button" role="listitem" data-provider={p.id} onClick={() => { setProvider(p.id); setStep(3); }}
              className="provider press-crisp flex items-center gap-3 rounded-xl bg-card px-4 py-3.5 text-left text-base font-medium shadow-crisp hover:bg-muted/60">
              <span aria-hidden className={cn("grid size-9 shrink-0 place-items-center rounded-lg text-sm font-semibold", p.id === "other" ? "bg-muted text-muted-foreground" : "bg-brand-accent/10 text-brand-accent-strong")}>{p.mark}</span>
              <span className="min-w-0 flex-1">{p.name}</span>
              <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
            </button>
          ))}
        </div>
        <Button variant="ghost" onClick={() => setStep(1)}><ArrowLeft aria-hidden /> Atrás</Button>
      </div>
    );
  } else if (step === 3) {
    const p = PROVIDERS.find((x) => x.id === provider) || PROVIDERS[PROVIDERS.length - 1];
    const g = group();
    const del = g.flatMap((d) => (d.last_check?.remove || []).map((r) => ({ d, r, cloud: d.last_check?.cloud && (r.type === "CNAME" || r.type === "A") })));
    const now = g.map((d) => nowLine(d, ip)).filter(Boolean);
    body = (
      <div className="space-y-6">
        <div className="space-y-1.5">
          <h2 className="text-xl font-semibold tracking-tight">Qué poner en {p.id === "other" ? "el panel de tu dominio" : p.name}</h2>
          <p className="text-muted-foreground">Son dos minutos. Ve haciendo cada paso en otra pestaña.</p>
        </div>
        {now.length ? <Alert kind="info" title="Ahora mismo"><ul>{now}</ul></Alert> : null}
        <Steps>
          {p.steps.map((s, i) => <Step key={i}>{rich(s, ip)}</Step>)}
        </Steps>
        {p.help ? (
          <p className="text-sm text-muted-foreground">Ayuda oficial de {p.name}: <a className="inline-flex items-center gap-1 text-brand-accent underline" href={p.help} target="_blank" rel="noopener noreferrer">abrir su guía<ExternalLink className="size-3.5" aria-hidden /></a></p>
        ) : null}
        <div className="space-y-3">
          <h3 className="text-lg font-semibold">Los registros que tienes que crear</h3>
          <RecordsTable domains={g} ip={ip} />
          <p className="text-sm text-muted-foreground">Si te pide «TTL», deja el que venga. <strong className="text-foreground">@</strong> significa «el dominio tal cual» (en algunos paneles se deja vacío).</p>
        </div>
        {del.length ? (
          <Alert kind="bad" title="Borra también estos registros viejos (si no, no funcionará)">
            <ul>{del.map(({ d, r, cloud }, i) => <li key={i}>Registro <strong>{r.type}</strong> con nombre <Mono>{d.record.name}</Mono> que apunta a <Mono>{r.value}</Mono>{cloud ? " (es el de la nube de DYPAI)" : ""}</li>)}</ul>
          </Alert>
        ) : null}
        <Alert kind="warn" title="Si tu dominio también recibe correo, NO toques los registros MX ni ningún otro: solo los de nombre @ y www.">
          No añadas registros de tipo AAAA. Si ya hay alguno con nombre @ o www, bórralo: hace que el candado de seguridad falle.
        </Alert>
        <div className="flex flex-wrap gap-2">
          <Button variant="brand" onClick={() => { setStep(4); runCheck(); }}>Ya lo he hecho: Comprobar</Button>
          <Button variant="ghost" onClick={() => setStep(2)}><ArrowLeft aria-hidden /> Otra empresa</Button>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="space-y-5">
        <div className="space-y-1.5">
          <h2 className="text-xl font-semibold tracking-tight">Comprobar</h2>
          <p className="text-muted-foreground">Miramos en Internet adónde apunta <strong className="text-foreground">{domain}</strong>. Los cambios pueden tardar unos minutos en verse.</p>
        </div>
        {result}
        <div className="flex flex-wrap gap-2">
          <Button variant="brand" id="check-again" onClick={runCheck}><RefreshCw aria-hidden /> Comprobar otra vez</Button>
          <Button variant="ghost" onClick={() => setStep(3)}><ArrowLeft aria-hidden /> Ver qué poner</Button>
          <Button variant="ghost" onClick={onDone}>Terminar</Button>
        </div>
      </div>
    );
  }

  return (
    <div id="domain-wizard" ref={box} className={cn(cardClass, "card wizard")}>
      <div className="flex items-center justify-between gap-3 border-b px-5 py-4 sm:px-6">
        <Stepper stages={stages} />
        <Button variant="ghost" size="icon-sm" onClick={onDone} aria-label="Cerrar el asistente"><X aria-hidden /></Button>
      </div>
      <div className="p-5 sm:p-6">{body}</div>
    </div>
  );
}

function DomainCard({ app, d, data, reload, openWizard }: { app: string; d: Dom; data: DomainsData; reload: () => void; openWizard: (s: { domain: string; data: DomainsData }) => void }) {
  const pair = data.domains.filter((x) => x.redirects_to === d.host);
  const active = d.status === "active";
  const [busy, setBusy] = React.useState(false);
  const check = async () => {
    setBusy(true);
    try {
      const r = await api<DomainsData>("POST", `${appPath(app)}/domains/check`, { domain: d.host });
      const c = (r.checks || []).find((x) => x.host === d.host);
      toast(c ? c.message : "Comprobado", c && c.verdict === "ok" ? "ok" : "warn");
      reload();
    } catch (ex: any) { toast(ex.message, "bad"); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    const yes = await confirm({
      title: `¿Quitar ${d.host}?`,
      text: [`Tu web dejará de verse en ${d.host}${pair.length ? ` y ${pair.map((x) => x.host).join(", ")}` : ""}.`, `Seguirá funcionando en ${data.web}.`],
      yes: "Sí, quitarlo", danger: true,
    });
    if (!yes) return;
    try { await api("DELETE", `${appPath(app)}/domains?domain=${encodeURIComponent(d.host)}`); toast(`${d.host} quitado`); reload(); }
    catch (ex: any) { toast(ex.message, "bad"); }
  };
  return (
    <article className={cn(cardClass, "card domain-card flex flex-col gap-3 p-5")}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted"><Globe className="size-4" aria-hidden /></span>
          <h3 className="truncate text-lg font-semibold">{d.host}</h3>
        </div>
        {stateBadge(d)}
      </div>
      {active
        ? <a className="inline-flex items-center gap-1 text-sm text-brand-accent hover:underline" href={d.url} target="_blank" rel="noopener noreferrer">{d.url}<ExternalLink className="size-3.5" aria-hidden /></a>
        : <p className="text-sm text-muted-foreground">{d.last_check ? d.last_check.message : "Todavía no lo hemos comprobado."}</p>}
      {pair.map((x) => <p key={x.host} className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">{stateBadge(x)}<strong className="text-foreground">{x.host}</strong> lleva a {d.host}</p>)}
      <div className="mt-1 flex flex-wrap gap-1.5">
        {active ? null : <Button size="sm" onClick={() => openWizard({ domain: d.host, data })}>Ver qué poner y comprobar</Button>}
        <Button variant="outline" size="sm" onClick={check} disabled={busy}><RefreshCw className={busy ? "animate-spin" : undefined} aria-hidden />Comprobar</Button>
        <Button variant="danger-ghost" size="sm" onClick={remove} aria-label={`Quitar ${d.host}`}><Trash2 aria-hidden />Quitar</Button>
      </div>
    </article>
  );
}

function Domains({ app, startNew }: { app: string; startNew: boolean }) {
  const [data, setData] = React.useState<DomainsData | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [wizard, setWizard] = React.useState<{ start: { domain: string; data: DomainsData } | null } | null>(startNew ? { start: null } : null);
  const reload = React.useCallback(async () => {
    try { setData(await api<DomainsData>("GET", `${appPath(app)}/domains`)); }
    catch (e: any) { if (e?.status !== 401) setError(e); }
  }, [app]);
  React.useEffect(() => { reload(); }, [reload]);
  if (error) return <ErrorAlert error={error} plain="No se han podido cargar los dominios de esta app." />;
  if (!data) return <Loading />;
  const mains = data.domains.filter((d) => d.main);
  const open = (start: { domain: string; data: DomainsData } | null) => { setWizard({ start }); setTimeout(() => document.getElementById("domain-wizard")?.scrollIntoView({ block: "start", behavior: "smooth" }), 30); };
  return (
    <div className="space-y-6">
      {mains.length ? (
        <div className="grid gap-4 md:grid-cols-2">
          {mains.map((d) => <DomainCard key={d.host} app={app} d={d} data={data} reload={reload} openWizard={open} />)}
        </div>
      ) : !wizard ? (
        <Card className="card empty">
          <CardContent className="flex flex-col items-center gap-2 py-12 text-center">
            <span className="mb-2 grid size-12 place-items-center rounded-2xl bg-brand-accent/10 text-brand-accent-strong"><Globe className="size-6" aria-hidden /></span>
            <p className="text-lg font-semibold">Tu app está en <a className="text-brand-accent hover:underline" href={data.web} target="_blank" rel="noopener noreferrer">{data.web.replace(/^https?:\/\//, "")}</a></p>
            <p className="max-w-md text-muted-foreground">¿Tienes un dominio propio, como mitienda.com? Conéctalo y tu web se verá también ahí.</p>
          </CardContent>
        </Card>
      ) : null}
      {wizard
        ? <Wizard key={wizard.start?.domain || "new"} app={app} start={wizard.start} onDone={() => { setWizard(null); reload(); }} />
        : <Button variant={mains.length ? "outline" : "brand"} id="connect-domain" onClick={() => open(null)}><Plus aria-hidden />Conectar un dominio</Button>}
    </div>
  );
}

export function DomainScreen({ params }: ScreenProps) {
  return (
    <AppScope screen="dominio" params={params} title="Dominios"
      description={<>Para que tu web se vea en tu propio dominio, por ejemplo <strong className="text-foreground">mitienda.com</strong>. Si lo tenías en DYPAI, es aquí donde lo cambias a tu servidor.</>}>
      {(app) => <Domains app={app} startNew={params[1] === "nuevo"} />}
    </AppScope>
  );
}
