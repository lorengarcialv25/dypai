// Login: centred, warm, with the logo. User + password from the install.
import * as React from "react";
import { ArrowRight, Eye, EyeOff, Loader2 } from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { cardClass } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { Field } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Alert, ErrorAlert } from "@/components/ui/alert";
import { Mono } from "@/components/ui/copy";

export function LoginScreen({ notice, onLogin }: { notice?: string; onLogin: (user: string, csrf: string) => void }) {
  const [userName, setUserName] = React.useState("admin");
  const [password, setPassword] = React.useState("");
  const [show, setShow] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<unknown>(null);
  const pass = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => { pass.current?.focus(); }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ user: string; csrf: string }>("POST", "/panel/api/login", { user: userName, password });
      onLogin(r.user, r.csrf);
    } catch (ex) {
      setError(ex);
      setPassword("");
      pass.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-wrap relative grid min-h-screen place-items-center overflow-hidden bg-sidebar px-4 py-10">
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-72 bg-gradient-to-b from-brand-accent/[0.07] to-transparent" />
      <div className="relative w-full max-w-[400px]">
        <div className="mb-8 flex flex-col items-center text-center">
          <span className="mb-5 grid size-14 place-items-center rounded-2xl bg-card shadow-crisp-raised">
            <img src="/dypai-logo.svg" alt="DYPAI" className="size-8" />
          </span>
          <h1 className="text-2xl font-semibold tracking-tight">Hola de nuevo</h1>
          <p className="mt-1.5 text-base text-muted-foreground">Entra en el panel de tu servidor DYPAI.</p>
        </div>
        <form className={cn(cardClass, "login space-y-4 p-6")} onSubmit={submit} noValidate>
          {notice && !error ? <Alert kind="info" title={notice} /> : null}
          {error ? <ErrorAlert error={error} /> : null}
          <Field label="Usuario" htmlFor="login-user">
            <Input id="login-user" name="username" autoComplete="username" required value={userName} onChange={(e) => setUserName(e.target.value)} />
          </Field>
          <Field label="Contraseña" htmlFor="login-pass">
            <div className="relative">
              <Input id="login-pass" ref={pass} name="password" type={show ? "text" : "password"} autoComplete="current-password" required
                className="pr-11" value={password} onChange={(e) => setPassword(e.target.value)} />
              <button type="button" onClick={() => setShow(!show)} aria-label={show ? "Ocultar la contraseña" : "Ver la contraseña"}
                className="absolute inset-y-0 right-0 grid w-10 place-items-center rounded-r-lg text-muted-foreground hover:text-foreground">
                {show ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
              </button>
            </div>
          </Field>
          <Button type="submit" variant="brand" size="lg" className="w-full" disabled={busy}>
            {busy ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {busy ? "Entrando…" : "Entrar"}
            {busy ? null : <ArrowRight aria-hidden />}
          </Button>
        </form>
        <p className="mt-6 text-center text-sm text-muted-foreground">
          El usuario y la contraseña te salieron al instalar DYPAI.<br />
          ¿No la recuerdas? En el servidor: <Mono>./dypai panel password</Mono>
        </p>
      </div>
    </div>
  );
}
