// Session (login / logout) and which screen to show.
import * as React from "react";
import { api, setCsrf, setOnUnauthorized } from "@/lib/api";
import { useRoute, type ScreenPath } from "@/lib/router";
import { Shell } from "@/components/layout/shell";
import { Loading } from "@/components/layout/page";
import { Toaster } from "@/components/ui/toast";
import { ConfirmHost } from "@/components/ui/confirm";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ErrorAlert } from "@/components/ui/alert";
import { LoginScreen } from "@/screens/login";
import { AppsScreen } from "@/screens/apps";
import { ConnectScreen } from "@/screens/connect";
import { ServicesScreen } from "@/screens/services";
import { DomainScreen } from "@/screens/domain";
import { DatosScreen } from "@/screens/datos";
import { VersionsScreen } from "@/screens/versions";
import { MoveScreen } from "@/screens/move";
import { HelpScreen } from "@/screens/help";

export interface ScreenProps { params: string[] }
const SCREENS: Record<ScreenPath, { title: string; C: React.ComponentType<ScreenProps> }> = {
  apps: { title: "Mis apps", C: AppsScreen },
  conectar: { title: "Conectar tu IA", C: ConnectScreen },
  servicios: { title: "Servicios y claves", C: ServicesScreen },
  dominio: { title: "Dominios", C: DomainScreen },
  datos: { title: "Datos", C: DatosScreen },
  versiones: { title: "Versiones y copias", C: VersionsScreen },
  mudanza: { title: "Mudanza desde DYPAI", C: MoveScreen },
  ayuda: { title: "Ayuda", C: HelpScreen },
};

class Boundary extends React.Component<{ children: React.ReactNode }, { error: unknown }> {
  state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) { return { error }; }
  render() {
    return this.state.error ? <ErrorAlert error={this.state.error} plain="No se ha podido cargar esta pantalla. Recarga la página." /> : this.props.children;
  }
}

export function App() {
  const [user, setUser] = React.useState<string | null | undefined>(undefined);
  const [notice, setNotice] = React.useState<string | undefined>();
  const route = useRoute();

  React.useEffect(() => {
    setOnUnauthorized(() => { setCsrf(null); setUser(null); setNotice("Tu sesión ha terminado. Vuelve a entrar."); });
    fetch("/panel/api/session", { credentials: "same-origin" })
      .then(async (r) => { if (!r.ok) throw new Error(); const d = await r.json(); setCsrf(d.csrf); setUser(d.user); })
      .catch(() => setUser(null));
  }, []);

  const screen = SCREENS[route.screen];
  React.useEffect(() => { document.title = user ? `${screen.title} · Panel de DYPAI` : "Entrar · Panel de DYPAI"; }, [screen, user]);

  const logout = async () => {
    try { await api("POST", "/panel/api/logout"); } catch { /* the session may be gone already */ }
    setCsrf(null);
    setUser(null);
    setNotice("Has salido del panel.");
  };

  let body: React.ReactNode;
  if (user === undefined) body = <div className="grid min-h-screen place-items-center"><Loading text="Cargando el panel…" /></div>;
  else if (user === null) body = <LoginScreen notice={notice} onLogin={(u, csrf) => { setCsrf(csrf); setNotice(undefined); setUser(u); }} />;
  else {
    const { C } = screen;
    body = (
      <Shell active={route.screen} user={user} onLogout={logout}>
        <Boundary key={route.screen + route.params.join("/")}><C params={route.params} /></Boundary>
      </Shell>
    );
  }
  return (
    <TooltipProvider delayDuration={300}>
      {body}
      <Toaster />
      <ConfirmHost />
    </TooltipProvider>
  );
}
