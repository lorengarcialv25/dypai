// «Servicios y claves» of an app: keys of its services (credentials), named
// secrets and «Entrar con Google». Values go in, never come back (the API
// has no way to read them).
import * as React from "react";
import { ExternalLink, KeyRound, Lock, Trash2 } from "lucide-react";
import { api, appPath, type AuthInfo, type CredentialType, type Saved } from "@/lib/api";
import { relativeDate } from "@/lib/format";
import type { ScreenProps } from "@/App";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle, cardClass } from "@/components/ui/card";
import { StatusBadge } from "@/components/ui/badge";
import { Field } from "@/components/ui/label";
import { Input, NativeSelect } from "@/components/ui/input";
import { Alert, ErrorAlert } from "@/components/ui/alert";
import { CodeBlock } from "@/components/ui/copy";
import { Step, Steps } from "@/components/ui/steps";
import { confirm } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { AppScope } from "@/components/layout/app-scope";
import { Loading } from "@/components/layout/page";
import { cn } from "@/lib/utils";

const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CRED_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/;

function SavedList({ app, credentials, secrets, types, reload }: { app: string; credentials: Saved[]; secrets: Saved[]; types: CredentialType[]; reload: () => void }) {
  const typeName = (t?: string) => types.find((x) => x.type === t)?.name || t || "";
  const del = async (kind: "credentials" | "secrets", name: string) => {
    const yes = await confirm({ title: `¿Borrar «${name}»?`, text: ["Lo que use esta clave en la app dejará de funcionar hasta que guardes otra.", "No se puede deshacer."], yes: "Sí, borrar", danger: true });
    if (!yes) return;
    try { await api("DELETE", `${appPath(app)}/${kind}?name=${encodeURIComponent(name)}`); toast(`«${name}» borrada`); reload(); }
    catch (e: any) { toast(e.message, "bad"); }
  };
  const rows = [
    ...credentials.filter((c) => !/_oauth$/.test(c.type || "")).map((c) => ({ kind: "credentials" as const, name: c.name, what: typeName(c.type), when: c.updated_at || c.created_at })),
    ...secrets.map((s) => ({ kind: "secrets" as const, name: s.name, what: "Valor secreto", when: s.updated_at || s.created_at })),
  ];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Claves guardadas</CardTitle>
        <CardDescription>Solo se ven los nombres: las claves están cifradas y nadie puede volver a leerlas, ni desde aquí ni desde tu IA. Para cambiar una, guárdala otra vez con el mismo nombre.</CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length ? (
          <ul className="divide-y rounded-lg ring-1 ring-inset ring-border">
            {rows.map((r) => (
              <li key={r.kind + r.name} className="flex items-center gap-3 px-4 py-3">
                <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"><Lock className="size-4" aria-hidden /></span>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{r.name}</p>
                  <p className="text-sm text-muted-foreground">{r.what} · guardada {relativeDate(r.when)}</p>
                </div>
                <Button variant="danger-ghost" size="sm" onClick={() => del(r.kind, r.name)} aria-label={`Borrar ${r.name}`}><Trash2 aria-hidden />Borrar</Button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="flex items-center gap-3 rounded-lg bg-muted/60 px-4 py-4 text-sm text-muted-foreground">
            <KeyRound className="size-4 shrink-0" aria-hidden /> Esta app no tiene claves guardadas todavía.
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CredentialForm({ app, types, reload }: { app: string; types: CredentialType[]; reload: () => void }) {
  const usable = React.useMemo(() => types.filter((t) => !t.oauth2 && t.type !== "custom").sort((a, b) => a.name.localeCompare(b.name, "es")), [types]);
  const [type, setType] = React.useState("");
  const [name, setName] = React.useState("");
  const [values, setValues] = React.useState<Record<string, string>>({});
  const [msg, setMsg] = React.useState<React.ReactNode>(null);
  const [busy, setBusy] = React.useState(false);
  const t = usable.find((x) => x.type === type);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!t) { setMsg(<StatusBadge kind="warn">Elige primero qué servicio quieres conectar.</StatusBadge>); return; }
    const n = name.trim();
    if (!CRED_NAME_RE.test(n)) { setMsg(<StatusBadge kind="warn">El nombre solo puede tener letras, números, espacios, puntos, guiones y _.</StatusBadge>); return; }
    const data: Record<string, string> = {};
    for (const f of t.fields) {
      const v = (values[f.name] || "").trim();
      if (f.required && !v) { setMsg(<StatusBadge kind="warn">Falta «{f.label}».</StatusBadge>); return; }
      if (v) data[f.name] = v;
    }
    setBusy(true);
    try {
      const r = await api<{ name: string }>("POST", `${appPath(app)}/credentials`, { name: n, type: t.type, data });
      setValues({});
      setMsg(<Alert kind="ok" title={`Guardada como «${r.name}»`}>Dile a tu IA: «usa la clave {r.name} en la app {app}».</Alert>);
      reload();
    } catch (ex) { setMsg(<ErrorAlert error={ex} plain="No se ha podido guardar la clave. Revisa los campos." />); }
    finally { setBusy(false); }
  };

  return (
    <form className={cn(cardClass, "card")} onSubmit={submit} noValidate>
      <CardHeader>
        <CardTitle>Añadir la clave de un servicio</CardTitle>
        <CardDescription>Por ejemplo OpenAI, Stripe o Resend. El servicio te da la clave en su web; tu IA te puede decir dónde.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Servicio" htmlFor="cred-type">
            <NativeSelect id="cred-type" value={type} onChange={(e) => {
              const v = e.target.value; setType(v); setValues({}); setMsg(null);
              if (!name || usable.some((x) => x.type === name)) setName(v);
            }}>
              <option value="">Elige un servicio…</option>
              {usable.map((x) => <option key={x.type} value={x.type}>{x.name}</option>)}
            </NativeSelect>
          </Field>
          <Field label="Nombre para reconocerla" htmlFor="cred-name">
            <Input id="cred-name" autoComplete="off" spellCheck={false} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        </div>
        {t ? (
          <div className="space-y-4 rounded-lg bg-muted/50 p-4">
            {t.description ? <p className="text-sm text-muted-foreground">{t.description}</p> : null}
            {t.fields.map((f) => (
              <Field key={f.name} label={<>{f.label}{f.required ? <span aria-hidden> *</span> : null}</>} optional={!f.required} hint={f.description} htmlFor={`f-${f.name}`}>
                {f.options ? (
                  <NativeSelect id={`f-${f.name}`} name={f.name} value={values[f.name] || ""} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}>
                    <option value="">—</option>
                    {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                  </NativeSelect>
                ) : (
                  <Input id={`f-${f.name}`} name={f.name} type={f.secret ? "password" : "text"} autoComplete={f.secret ? "new-password" : "off"} spellCheck={false}
                    placeholder={f.placeholder || ""} value={values[f.name] || ""} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })} />
                )}
              </Field>
            ))}
          </div>
        ) : null}
        {msg}
        <Button type="submit" disabled={busy}>Guardar clave</Button>
      </CardContent>
    </form>
  );
}

function GoogleCard({ app, auth, reload }: { app: string; auth: AuthInfo; reload: () => void }) {
  const on = !!auth.providers?.find((p) => p.provider === "google")?.enabled;
  const [id, setId] = React.useState("");
  const [secret, setSecret] = React.useState("");
  const [msg, setMsg] = React.useState<React.ReactNode>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id.trim() || !secret.trim()) { setMsg(<StatusBadge kind="warn">Pega los dos datos: el ID de cliente y el secreto.</StatusBadge>); return; }
    try {
      await api("POST", `${appPath(app)}/auth/google`, { client_id: id.trim(), client_secret: secret.trim(), enabled: true });
      setId(""); setSecret(""); setMsg(null);
      toast("«Entrar con Google» activado");
      reload();
    } catch (ex) { setMsg(<ErrorAlert error={ex} plain="No se ha podido activar." />); }
  };
  const off = async () => {
    if (!(await confirm({ title: "¿Quitar «Entrar con Google»?", text: "Tus usuarios no podrán entrar con Google hasta que lo actives otra vez.", yes: "Sí, quitarlo", danger: true }))) return;
    try { await api("POST", `${appPath(app)}/auth/google`, { enabled: false }); toast("«Entrar con Google» quitado"); reload(); } catch (ex: any) { toast(ex.message, "bad"); }
  };
  return (
    <form className={cn(cardClass, "card")} onSubmit={submit} noValidate>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <CardTitle>Entrar con Google</CardTitle>
          <CardDescription>Para que tus usuarios entren en la app con su cuenta de Google.</CardDescription>
        </div>
        {on ? <StatusBadge kind="ok">Activado</StatusBadge> : <StatusBadge kind="todo">Desactivado</StatusBadge>}
      </CardHeader>
      <CardContent>
        <Steps>
          <Step>
            Entra en <a className="inline-flex items-center gap-1 text-brand-accent underline" href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer">la consola de Google Cloud<ExternalLink className="size-3.5" aria-hidden /></a>. La primera vez te pedirá rellenar la «pantalla de consentimiento»: basta con el nombre de la app y tu correo.
          </Step>
          <Step>Pulsa <strong>Crear credenciales → ID de cliente de OAuth → Aplicación web</strong>.</Step>
          <Step>
            <p>En <strong>URIs de redirección autorizados</strong> pega esta dirección y guarda:</p>
            <CodeBlock text={auth.callback_urls.google} />
          </Step>
          <Step>
            <p>Copia el <strong>ID de cliente</strong> y el <strong>secreto del cliente</strong> y pégalos aquí:</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="ID de cliente" htmlFor="google-id"><Input id="google-id" autoComplete="off" spellCheck={false} placeholder="123…apps.googleusercontent.com" value={id} onChange={(e) => setId(e.target.value)} /></Field>
              <Field label="Secreto del cliente" htmlFor="google-secret"><Input id="google-secret" type="password" autoComplete="new-password" placeholder="GOCSPX-…" value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
            </div>
            {msg}
            <div className="flex flex-wrap gap-2 pt-1">
              <Button type="submit">{on ? "Guardar datos nuevos" : "Activar"}</Button>
              {on ? <Button variant="danger-ghost" onClick={off}>Quitar</Button> : null}
            </div>
          </Step>
        </Steps>
      </CardContent>
    </form>
  );
}

function SecretForm({ app, reload }: { app: string; reload: () => void }) {
  const [name, setName] = React.useState("");
  const [value, setValue] = React.useState("");
  const [msg, setMsg] = React.useState<React.ReactNode>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!SECRET_NAME_RE.test(n)) { setMsg(<StatusBadge kind="warn">Nombre: letras sin acentos, números y _, empezando por una letra (por ejemplo MI_API_KEY).</StatusBadge>); return; }
    if (!value) { setMsg(<StatusBadge kind="warn">Escribe el valor.</StatusBadge>); return; }
    try {
      await api("POST", `${appPath(app)}/secrets`, { name: n, value });
      setValue("");
      setMsg(<Alert kind="ok" title="Guardado">La app lo usa como <code>{"${secrets." + n + "}"}</code>.</Alert>);
      reload();
    } catch (ex) { setMsg(<ErrorAlert error={ex} plain="No se ha podido guardar." />); }
  };
  return (
    <form className={cn(cardClass, "card")} onSubmit={submit} noValidate>
      <CardHeader>
        <CardTitle>Guardar un valor secreto suelto</CardTitle>
        <CardDescription>Para servicios que no están en la lista: un nombre y su valor.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Nombre" htmlFor="secret-name"><Input id="secret-name" autoComplete="off" spellCheck={false} placeholder="MI_API_KEY" maxLength={64} value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Valor" htmlFor="secret-value"><Input id="secret-value" type="password" autoComplete="new-password" value={value} onChange={(e) => setValue(e.target.value)} /></Field>
        </div>
        {msg}
        <Button type="submit">Guardar valor</Button>
      </CardContent>
    </form>
  );
}

function Services({ app }: { app: string }) {
  const [data, setData] = React.useState<{ credentials: Saved[]; secrets: Saved[]; types: CredentialType[]; auth: AuthInfo } | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const reload = React.useCallback(async () => {
    try {
      const [credentials, secrets, types, auth] = await Promise.all([
        api("GET", `${appPath(app)}/credentials`), api("GET", `${appPath(app)}/secrets`),
        api("GET", `${appPath(app)}/credentials/types`), api("GET", `${appPath(app)}/auth`),
      ]);
      setData({ credentials, secrets, types, auth });
    } catch (e: any) { if (e?.status !== 401) setError(e); }
  }, [app]);
  React.useEffect(() => { reload(); }, [reload]);
  if (error) return <ErrorAlert error={error} plain="No se han podido cargar los servicios de esta app." />;
  if (!data) return <Loading />;
  return (
    <div className="space-y-6">
      <SavedList app={app} credentials={data.credentials} secrets={data.secrets} types={data.types} reload={reload} />
      <CredentialForm app={app} types={data.types} reload={reload} />
      <GoogleCard app={app} auth={data.auth} reload={reload} />
      <SecretForm app={app} reload={reload} />
    </div>
  );
}

export function ServicesScreen({ params }: ScreenProps) {
  return (
    <AppScope screen="servicios" params={params} title="Servicios y claves"
      description="Las claves que tu app usa para hablar con otros servicios: inteligencia artificial, pagos, correo, entrar con Google…">
      {(app) => <Services app={app} />}
    </AppScope>
  );
}
