// «Conectar tu IA»: the MCP config for Claude Code, Claude Desktop, Cursor
// and Codex with this server's address and token already filled in.
// The connection is called «dypai-box» (test/panel.sh checks these blocks).
import * as React from "react";
import { Eye, EyeOff, KeyRound, MessageSquareText, RotateCw } from "lucide-react";
import { api, type ConnectInfo } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Alert, ErrorAlert } from "@/components/ui/alert";
import { CodeBlock, CopyButton } from "@/components/ui/copy";
import { Step, Steps } from "@/components/ui/steps";
import { confirm } from "@/components/ui/confirm";
import { toast } from "@/components/ui/toast";
import { Loading, PageHeader } from "@/components/layout/page";
import { cn } from "@/lib/utils";

const HIDDEN = "••••••••••••••••";
type OS = "mac" | "windows" | "linux";

function tabsFor(info: ConnectInfo, os: OS, user: string, show: boolean) {
  const tok = show ? info.token : HIDDEN;
  const u = user.trim() || "TU_USUARIO";
  const home = os === "windows" ? `C:\\Users\\${u}` : os === "linux" ? `/home/${u}` : `/Users/${u}`;
  const file = `${home}${os === "windows" ? "\\" : "/"}dypai-mcp.ts`;
  const ccPath = os === "windows" ? `"%USERPROFILE%\\dypai-mcp.ts"` : "~/dypai-mcp.ts";
  const jsonCfg = (t: string) => JSON.stringify({ mcpServers: { "dypai-box": { command: "bun", args: [file], env: { DYPAI_URL: info.admin_url, DYPAI_TOKEN: t } } } }, null, 2);
  const tomlCfg = (t: string) => `[mcp_servers.dypai-box]\ncommand = "bun"\nargs = ['${file}']\nenv = { DYPAI_URL = "${info.admin_url}", DYPAI_TOKEN = "${t}" }`;
  return [
    {
      id: "claude-code", label: "Claude Code",
      where: "Abre la Terminal (la misma en la que usas Claude Code) y pega esto:",
      real: `claude mcp add dypai-box -e DYPAI_URL=${info.admin_url} -e DYPAI_TOKEN=${info.token} -- bun ${ccPath}`,
      shown: `claude mcp add dypai-box -e DYPAI_URL=${info.admin_url} -e DYPAI_TOKEN=${tok} -- bun ${ccPath}`,
      after: "Cierra Claude Code y vuelve a abrirlo.", needsPath: false,
    },
    {
      id: "claude-desktop", label: "Claude Desktop",
      where: "En Claude Desktop: Ajustes → Desarrollador → Editar configuración. Se abre el fichero claude_desktop_config.json; pega esto (si ya tenía algo dentro, pídele ayuda a tu Claude para juntarlo):",
      real: jsonCfg(info.token), shown: jsonCfg(tok),
      after: "Guarda el fichero, cierra Claude Desktop y vuelve a abrirlo.", needsPath: true,
    },
    {
      id: "cursor", label: "Cursor",
      where: "En Cursor: Ajustes → MCP → «Add new global MCP server». Se abre el fichero mcp.json; pega esto:",
      real: jsonCfg(info.token), shown: jsonCfg(tok),
      after: "Guarda el fichero. Cursor lo detecta solo.", needsPath: true,
    },
    {
      id: "codex", label: "Codex",
      where: "Abre el fichero ~/.codex/config.toml (créalo si no existe) y pega esto al final:",
      real: tomlCfg(info.token), shown: tomlCfg(tok),
      after: "Guarda el fichero y vuelve a abrir Codex.", needsPath: true,
    },
  ];
}

function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: [T, string][]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded-lg bg-muted p-1">
      {options.map(([v, l]) => (
        <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}
          className={cn("h-8 rounded-md px-3 text-sm font-medium transition-colors", v === value ? "bg-card text-foreground shadow-crisp" : "text-muted-foreground hover:text-foreground")}>
          {l}
        </button>
      ))}
    </div>
  );
}

export function ConnectScreen() {
  const [info, setInfo] = React.useState<ConnectInfo | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [tab, setTab] = React.useState(() => localStorage.getItem("dypai-tab") || "claude-code");
  const [os, setOs] = React.useState<OS>(() => (navigator.platform.toLowerCase().includes("win") ? "windows" : navigator.platform.toLowerCase().includes("linux") ? "linux" : "mac"));
  const [user, setUser] = React.useState("");
  const [show, setShow] = React.useState(false);

  React.useEffect(() => { api<ConnectInfo>("GET", "/panel/api/connect").then(setInfo).catch((e) => e?.status !== 401 && setError(e)); }, []);

  const rotate = async () => {
    const yes = await confirm({
      title: "¿Cambiar la clave?",
      text: ["La clave actual dejará de funcionar ahora mismo.", "Tu IA no podrá tocar tus apps hasta que pegues otra vez el bloque nuevo."],
      yes: "Sí, cambiar la clave", danger: true,
    });
    if (!yes) return;
    try {
      setInfo(await api<ConnectInfo>("POST", "/panel/api/token/rotate"));
      setShow(false);
      toast("Clave cambiada. Pega el bloque nuevo en tu IA.");
    } catch (e) { setError(e); }
  };

  const header = <PageHeader title="Conectar tu IA" description="Así tu Claude (u otra IA) puede crear y cambiar tus apps por ti. Se hace una sola vez, en tu ordenador." />;
  if (!info) return <>{header}{error ? <ErrorAlert error={error} plain="No se ha podido cargar la conexión." /> : <Loading />}</>;

  const tabs = tabsFor(info, os, user, show);
  const t = tabs.find((x) => x.id === tab) || tabs[0];
  const bun = os === "windows" ? 'powershell -c "irm bun.sh/install.ps1 | iex"' : "curl -fsSL https://bun.sh/install | bash";
  const dl = os === "windows" ? `curl.exe -o "%USERPROFILE%\\dypai-mcp.ts" ${info.mcp_url}` : `curl -o ~/dypai-mcp.ts ${info.mcp_url}`;

  return (
    <>
      {header}
      {error ? <ErrorAlert error={error} plain="No se ha podido cambiar la clave." /> : null}
      <div className="space-y-6">
        <Card>
          <CardContent className="space-y-6">
            <div className="flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
              <div className="space-y-2">
                <p className="text-sm font-medium">¿Qué IA usas?</p>
                <Tabs value={t.id} onValueChange={(v) => { setTab(v); localStorage.setItem("dypai-tab", v); }}>
                  <TabsList className="tabs h-auto flex-wrap justify-start">
                    {tabs.map((x) => <TabsTrigger key={x.id} value={x.id}>{x.label}</TabsTrigger>)}
                  </TabsList>
                </Tabs>
              </div>
              <div className="space-y-2">
                <p className="text-sm font-medium">Tu ordenador</p>
                <Segmented label="Tu ordenador" value={os} onChange={setOs} options={[["mac", "Mac"], ["windows", "Windows"], ["linux", "Linux"]]} />
              </div>
            </div>

            <Steps>
              <Step title="Instala Bun">
                <p>Es el programa que hace funcionar la conexión. En la Terminal de tu ordenador pega:</p>
                <CodeBlock text={bun} />
              </Step>
              <Step title="Descarga la herramienta de DYPAI">
                <p>Se descarga desde tu propio servidor:</p>
                <CodeBlock text={dl} />
              </Step>
              <Step title={`Conecta ${t.label}`}>
                <p>{t.where}</p>
                {t.needsPath ? (
                  <label className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-muted-foreground">Tu usuario del ordenador:</span>
                    <Input value={user} onChange={(e) => setUser(e.target.value)} placeholder="TU_USUARIO" autoComplete="off" spellCheck={false} className="h-9 w-48 text-sm" />
                  </label>
                ) : null}
                <CodeBlock text={t.real} shown={t.shown} />
                <div className="flex flex-wrap items-center gap-3">
                  <Button variant="ghost" size="sm" onClick={() => setShow(!show)} aria-pressed={show}>
                    {show ? <EyeOff aria-hidden /> : <Eye aria-hidden />}{show ? "Ocultar la clave" : "Ver la clave"}
                  </Button>
                  <span className="text-xs text-muted-foreground">«Copiar» copia la clave de verdad aunque se vea oculta.</span>
                </div>
                <p className="text-sm font-medium text-foreground">{t.after}</p>
              </Step>
            </Steps>
          </CardContent>
        </Card>

        <Alert kind="ok" title="Pruébalo">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2"><MessageSquareText className="size-4 shrink-0 text-muted-foreground" aria-hidden />Pídele a tu IA: «Enséñame qué apps tengo en mi servidor».</p>
            <CopyButton text="Enséñame qué apps tengo en mi servidor." size="xs" />
          </div>
        </Alert>

        <Alert kind="info" title="La conexión se llama «dypai-box»">
          <p>Si tenías conectado el DYPAI de la nube (una conexión llamada «dypai»), puedes quitarlo:</p>
          <CodeBlock text="claude mcp remove dypai" className="my-2" />
          <p className="text-xs text-muted-foreground">En Claude Desktop, Cursor o Codex: borra el bloque «dypai» del mismo fichero donde pegaste el nuevo.</p>
        </Alert>

        <Card>
          <CardHeader className="flex-row items-start gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted"><KeyRound className="size-4" aria-hidden /></span>
            <div className="space-y-1">
              <CardTitle>La clave de tu IA</CardTitle>
              <CardDescription>Es como una contraseña: quien la tenga puede cambiar todas tus apps. No la compartas.</CardDescription>
            </div>
          </CardHeader>
          <CardContent className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-body">Si crees que alguien la ha visto, cámbiala. Luego vuelve a pegar el bloque de arriba en tu IA.</p>
            <Button variant="danger-ghost" onClick={rotate} className="ring-1 ring-inset ring-danger/30"><RotateCw aria-hidden /> Cambiar la clave</Button>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
