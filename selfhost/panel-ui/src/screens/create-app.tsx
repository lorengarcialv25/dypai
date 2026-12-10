// «Crear app» in two steps:
//   1. the name → its address, checked while typing;
//   2. creating → ready, with what to do next.
// The server does it all in ONE call (POST /panel/api/apps: database, file
// storage, web, then it waits for the app to answer). So step 2 does not
// pretend to know which part is running: it lists what is being prepared,
// and ticks it when the server says it is done.
import * as React from "react";
import { ArrowLeft, ArrowRight, CheckCircle2, ChevronDown, Database, ExternalLink, FolderOpen, Globe, Loader2, MessageSquareText, Rocket } from "lucide-react";
import { api, type Created } from "@/lib/api";
import { toSlug } from "@/lib/format";
import { to } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/badge";
import { Alert, ErrorAlert } from "@/components/ui/alert";
import { Phrase } from "@/components/ui/copy";
import { Link } from "@/components/layout/link";
import { cn } from "@/lib/utils";

const tile = "press-crisp flex items-center gap-3.5 rounded-xl px-4 py-3.5";

const NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** What is wrong with the address, in plain words (null = fine). */
function problem(slug: string, existing: string[]): string | null {
  if (!slug) return "Escribe al menos una letra o un número.";
  if (!/^[a-z]/.test(slug)) return "La dirección tiene que empezar por una letra.";
  if (slug.length < 3) return "Un poco más largo: mínimo 3 letras.";
  if (existing.includes(slug)) return "Ya tienes una app con esa dirección. Prueba otro nombre.";
  return NAME_RE.test(slug.replace(/-+$/, "")) ? null : "Ese nombre no sirve como dirección. Prueba con otro.";
}

const PREPARE = [
  { Icon: Database, short: "Base de datos", label: "Su base de datos", detail: "Donde se guardan clientes, pedidos, reservas…" },
  { Icon: FolderOpen, short: "Archivos", label: "Su espacio para archivos", detail: "Fotos, PDF y lo que suban tus usuarios" },
  { Icon: Globe, short: "Web", label: "Su web y su dirección", detail: "Una primera página para empezar" },
  { Icon: Rocket, short: "En marcha", label: "Ponerla en marcha", detail: "Comprobar que responde" },
];

function Preparing({ result, failed }: { result: Created | null; failed: boolean }) {
  // After the answer, tick the list one by one (it is all done already).
  const [ticked, setTicked] = React.useState(0);
  React.useEffect(() => {
    if (!result) return;
    let n = 0;
    const t = setInterval(() => { n++; setTicked(n); if (n >= PREPARE.length) clearInterval(t); }, 160);
    return () => clearInterval(t);
  }, [result]);
  return (
    <ul className="progress space-y-1" aria-label="Lo que se está preparando">
      {PREPARE.map(({ Icon, label, detail }, i) => {
        const done = !!result && i < ticked;
        const slow = done && i === PREPARE.length - 1 && !result!.ready;
        return (
          <li key={label} className="flex items-center gap-3 rounded-lg px-2 py-2">
            <span className={cn("grid size-9 shrink-0 place-items-center rounded-lg transition-colors", done ? "bg-success/10 text-success" : "bg-muted text-muted-foreground")}>
              <Icon className="size-4" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-base font-medium">{label}</p>
              <p className="text-sm text-muted-foreground">{detail}</p>
            </div>
            {failed ? <StatusBadge kind="todo">Sin hacer</StatusBadge>
              : slow ? <StatusBadge kind="warn">Tarda un poco</StatusBadge>
              : done ? <StatusBadge kind="ok">Listo</StatusBadge>
              : <StatusBadge kind="busy">Preparando</StatusBadge>}
          </li>
        );
      })}
    </ul>
  );
}

export function CreateAppDialog({ open, existing, onClose, onCreated }: { open: boolean; existing: string[]; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = React.useState("");
  const [step, setStep] = React.useState<1 | 2>(1);
  const [result, setResult] = React.useState<Created | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [base, setBase] = React.useState("tudominio.com");
  const [ask, setAsk] = React.useState(false);
  const [touched, setTouched] = React.useState(false);
  const input = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (!open) return;
    setName(""); setStep(1); setResult(null); setError(null); setAsk(false); setTouched(false);
    api<{ base_domain: string }>("GET", "/panel/api/settings").then((s) => setBase(s.base_domain)).catch(() => {});
    setTimeout(() => input.current?.focus(), 30);
  }, [open]);

  const slug = toSlug(name).replace(/-+$/, "");
  const issue = problem(slug, existing);
  const busy = step === 2 && !result && !error;

  const create = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setTouched(true);
    if (issue) { input.current?.focus(); return; }
    setStep(2); setError(null); setResult(null);
    try {
      const r = await api<Created>("POST", "/panel/api/apps", { name: slug });
      setResult(r);
      onCreated();
    } catch (ex) {
      setError(ex);
    }
  };

  const display = name.trim() || slug;
  const phrase = `En mi app ${result?.app ?? slug}, pon en la portada el nombre «${display}», mi horario y mi teléfono, y publícala.`;
  const ready = !!result;

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }} dismissable={!busy} aria-labelledby="create-title" className="create-app max-w-xl">
      {step === 1 ? (
        <form onSubmit={create} noValidate>
          <DialogHeader>
            <p className="text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Paso 1 de 2</p>
            <DialogTitle id="create-title">¿Cómo se llama tu app?</DialogTitle>
            <DialogDescription>Por ejemplo, el nombre de tu negocio. Con él preparamos su dirección en Internet.</DialogDescription>
          </DialogHeader>
          <DialogClose onClick={onClose} />
          <DialogBody className="space-y-4">
            <label htmlFor="new-app-name" className="sr-only">Nombre de la app</label>
            <Input id="new-app-name" ref={input} autoComplete="off" spellCheck={false} maxLength={60}
              placeholder="Peluquería Ana" value={name} aria-invalid={touched && !!issue} aria-describedby="new-app-address new-app-check"
              onChange={(e) => setName(e.target.value)} onBlur={() => name && setTouched(true)}
              className="h-14 rounded-xl px-4 text-xl font-medium" />
            <div id="new-app-address" className="address rounded-xl bg-muted/70 px-4 py-3.5">
              <p className="text-xs text-muted-foreground">Su dirección será</p>
              <p className="mt-1 flex items-center gap-2 text-lg">
                <Globe className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 break-all">
                  <strong className={cn("font-semibold", slug ? "text-foreground" : "text-muted-foreground")}>{slug || "tu-app"}</strong>
                  <span className="text-muted-foreground">.{base}</span>
                </span>
              </p>
            </div>
            <div id="new-app-check" aria-live="polite" className="min-h-6">
              {!name ? (
                <p className="text-sm text-muted-foreground">Sin acentos ni espacios en la dirección: los quitamos nosotros.</p>
              ) : issue ? (
                touched || slug.length >= 3 ? <StatusBadge kind="warn">{issue}</StatusBadge> : <p className="text-sm text-muted-foreground">Sigue escribiendo…</p>
              ) : (
                <StatusBadge kind="ok">¡Buen nombre! Esa dirección está libre.</StatusBadge>
              )}
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={onClose}>Cancelar</Button>
            <Button type="submit" variant="brand" disabled={!!issue && touched}>Crear app <ArrowRight aria-hidden /></Button>
          </DialogFooter>
        </form>
      ) : (
        <div>
          <DialogHeader>
            <p className="text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">Paso 2 de 2</p>
            {error ? (
              <DialogTitle id="create-title">No se ha podido crear</DialogTitle>
            ) : ready ? (
              <div className="flex items-center gap-3">
                <CheckCircle2 className="size-7 shrink-0 text-success" aria-hidden />
                <DialogTitle id="create-title">¡Lista! «{result!.app}» ya funciona</DialogTitle>
              </div>
            ) : (
              <div className="flex items-center gap-3">
                <Loader2 className="size-6 shrink-0 animate-spin text-brand-accent" aria-hidden />
                <DialogTitle id="create-title">Creando tu app…</DialogTitle>
              </div>
            )}
            <DialogDescription>
              {error ? "No ha cambiado nada en tu servidor. Puedes volver e intentarlo otra vez."
                : ready ? <>Ya está en <a className="text-brand-accent underline-offset-2 hover:underline" href={result!.web} target="_blank" rel="noopener noreferrer">{result!.web.replace(/^https?:\/\//, "")}</a>. ¿Qué quieres hacer ahora?</>
                : "Tarda unos segundos. Puedes dejar esta ventana abierta."}
            </DialogDescription>
          </DialogHeader>
          {ready ? <DialogClose onClick={onClose} /> : null}
          <DialogBody className="space-y-4">
            {error ? <ErrorAlert error={error} /> : null}
            {!ready ? <Preparing result={result} failed={!!error} /> : (
              <>
                <ul className="progress flex flex-wrap gap-1.5" aria-label="Lo que se ha preparado">
                  {PREPARE.map((s, i) => (
                    <li key={s.label}>
                      {i === PREPARE.length - 1 && !result!.ready
                        ? <StatusBadge kind="warn">{s.short}: tarda un poco más</StatusBadge>
                        : <StatusBadge kind="ok">{s.short}</StatusBadge>}
                    </li>
                  ))}
                </ul>
                <div className="grid gap-2.5">
                  <a href={result!.web} target="_blank" rel="noopener noreferrer" className={cn(tile, "bg-btn-brand text-btn-brand-ink shadow-crisp-accent hover:bg-btn-brand-hover")}>
                    <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-white/15"><ExternalLink className="size-5" aria-hidden /></span>
                    <span className="flex-1"><span className="block text-base font-semibold">Abrir mi app</span><span className="block text-sm opacity-90">Mira cómo ha quedado su primera página</span></span>
                    <ArrowRight className="size-4" aria-hidden />
                  </a>
                  <Link href={to("dominio", result!.app, "nuevo")} onClick={onClose} className={cn(tile, "bg-card shadow-crisp hover:bg-muted/60")}>
                    <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted"><Globe className="size-5" aria-hidden /></span>
                    <span className="flex-1"><span className="block text-base font-semibold">Conectar mi dominio</span><span className="block text-sm text-muted-foreground">Para que se vea en tu propia dirección, como minegocio.com</span></span>
                    <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
                  </Link>
                  <button type="button" id="ask-claude" onClick={() => setAsk(!ask)} aria-expanded={ask} className={cn(tile, "bg-card text-left shadow-crisp hover:bg-muted/60")}>
                    <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted"><MessageSquareText className="size-5" aria-hidden /></span>
                    <span className="flex-1"><span className="block text-base font-semibold">Pídele cambios a tu Claude</span><span className="block text-sm text-muted-foreground">Te damos una frase de ejemplo para copiar</span></span>
                    <ChevronDown className={cn("size-4 text-muted-foreground transition-transform", ask && "rotate-180")} aria-hidden />
                  </button>
                </div>
              </>
            )}
            {ready && ask ? (
              <div className="animate-fade-up space-y-2.5">
                <p className="text-sm text-body">Pégasela a tu Claude y cámbiala a tu gusto: le hablas como a una persona.</p>
                <Phrase text={phrase} />
                <p className="text-sm text-muted-foreground">
                  ¿Tu Claude todavía no está conectado a tu servidor? <Link href={to("conectar")} onClick={onClose} className="text-brand-accent underline">Conéctalo aquí</Link>.
                </p>
              </div>
            ) : null}
            {ready && result!.dns.length ? (
              <Alert kind="info" title="Para que se vea en Internet">
                En el panel de tu dominio, crea dos registros de tipo A que apunten a la IP de este servidor: <strong>{result!.dns.join(" y ")}</strong>.
              </Alert>
            ) : null}
          </DialogBody>
          <DialogFooter>
            {error ? (
              <>
                <Button variant="ghost" onClick={onClose}>Cerrar</Button>
                <Button variant="brand" onClick={() => { setStep(1); setError(null); }}><ArrowLeft aria-hidden /> Volver</Button>
              </>
            ) : ready ? (
              <Button variant="ghost" onClick={onClose}>Cerrar</Button>
            ) : (
              <Button variant="ghost" disabled>Creando…</Button>
            )}
          </DialogFooter>
        </div>
      )}
    </Dialog>
  );
}
