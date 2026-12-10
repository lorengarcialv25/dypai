// «Conectar tu IA»: the MCP config for Claude Code, Claude Desktop, Cursor
// and Codex with this server's address and token already filled in.
import { api, h, badge, codeBlock, confirmDialog, errorBox, loading, toast } from "./ui.js";

const HIDDEN = "••••••••••••••••";

function tabsFor(info, state) {
  const tok = () => (state.show ? info.token : HIDDEN);
  const home = () => {
    const u = state.user.trim();
    if (state.os === "windows") return `C:\\Users\\${u || "TU_USUARIO"}`;
    if (state.os === "linux") return `/home/${u || "TU_USUARIO"}`;
    return `/Users/${u || "TU_USUARIO"}`;
  };
  const file = () => `${home()}${state.os === "windows" ? "\\" : "/"}dypai-mcp.ts`;
  const ccPath = () => (state.os === "windows" ? `"%USERPROFILE%\\dypai-mcp.ts"` : "~/dypai-mcp.ts");
  const jsonCfg = (t) => JSON.stringify({ mcpServers: { "dypai-box": { command: "bun", args: [file()], env: { DYPAI_URL: info.admin_url, DYPAI_TOKEN: t } } } }, null, 2);
  const tomlCfg = (t) => `[mcp_servers.dypai-box]\ncommand = "bun"\nargs = ['${file()}']\nenv = { DYPAI_URL = "${info.admin_url}", DYPAI_TOKEN = "${t}" }`;
  return [
    {
      id: "claude-code", label: "Claude Code",
      where: "Abre la Terminal (la misma en la que usas Claude Code) y pega esto:",
      real: () => `claude mcp add dypai-box -e DYPAI_URL=${info.admin_url} -e DYPAI_TOKEN=${info.token} -- bun ${ccPath()}`,
      shown: () => `claude mcp add dypai-box -e DYPAI_URL=${info.admin_url} -e DYPAI_TOKEN=${tok()} -- bun ${ccPath()}`,
      after: "Cierra y vuelve a abrir Claude Code.",
      needsPath: false,
    },
    {
      id: "claude-desktop", label: "Claude Desktop",
      where: "En Claude Desktop: Ajustes → Desarrollador → Editar configuración. Se abre el fichero claude_desktop_config.json: pega esto (si ya tenía algo dentro, pídele ayuda a tu Claude para juntarlo):",
      real: () => jsonCfg(info.token), shown: () => jsonCfg(tok()),
      after: "Guarda el fichero y cierra y vuelve a abrir Claude Desktop.",
      needsPath: true,
    },
    {
      id: "cursor", label: "Cursor",
      where: "En Cursor: Ajustes → MCP → «Add new global MCP server». Se abre el fichero mcp.json: pega esto:",
      real: () => jsonCfg(info.token), shown: () => jsonCfg(tok()),
      after: "Guarda el fichero. Cursor lo detecta solo.",
      needsPath: true,
    },
    {
      id: "codex", label: "Codex",
      where: "Abre el fichero ~/.codex/config.toml (créalo si no existe) y pega esto al final:",
      real: () => tomlCfg(info.token), shown: () => tomlCfg(tok()),
      after: "Guarda el fichero y vuelve a abrir Codex.",
      needsPath: true,
    },
  ];
}

function installSteps(info, state) {
  const bun = state.os === "windows"
    ? 'powershell -c "irm bun.sh/install.ps1 | iex"'
    : "curl -fsSL https://bun.sh/install | bash";
  const dl = state.os === "windows"
    ? `curl.exe -o "%USERPROFILE%\\dypai-mcp.ts" ${info.mcp_url}`
    : `curl -o ~/dypai-mcp.ts ${info.mcp_url}`;
  return [
    h("li", h("strong", "Instala Bun"), " (el programa que hace funcionar la conexión). En la Terminal de tu ordenador pega:", codeBlock(() => bun).el),
    h("li", h("strong", "Descarga la herramienta de DYPAI"), " desde tu servidor:", codeBlock(() => dl).el),
  ];
}

export async function connectScreen(main) {
  main.replaceChildren(h("h1", "Conectar tu IA"), loading());
  let info = await api("GET", "/panel/api/connect");
  const state = { tab: localStorage.getItem("dypai-tab") || "claude-code", show: false, os: navigator.platform.toLowerCase().includes("win") ? "windows" : "mac", user: "" };
  const body = h("div");

  const draw = () => {
    const tabs = tabsFor(info, state);
    const tab = tabs.find((t) => t.id === state.tab) || tabs[0];
    const tabBar = h("div.tabs", { role: "tablist" }, tabs.map((t) => h(`button.tab${t.id === tab.id ? ".active" : ""}`, {
      type: "button", role: "tab", "aria-selected": t.id === tab.id ? "true" : "false",
      onclick: () => { state.tab = t.id; localStorage.setItem("dypai-tab", t.id); draw(); },
    }, t.id === tab.id ? "● " : "", t.label)));
    const osPick = h("div.row",
      h("label.field.inline", h("span", "Tu ordenador"),
        h("select", { onchange: (e) => { state.os = e.target.value; draw(); } },
          [["mac", "Mac"], ["windows", "Windows"], ["linux", "Linux"]].map(([v, l]) => h("option", { value: v, selected: v === state.os }, l)))),
      tab.needsPath ? h("label.field.inline", h("span", "Tu usuario del ordenador"),
        h("input", { value: state.user, placeholder: "TU_USUARIO", autocomplete: "off", spellcheck: "false", onchange: (e) => { state.user = e.target.value; draw(); } })) : null);
    const block = codeBlock(tab.real, tab.shown);
    const toggle = h("button.btn.small.secondary", { type: "button", onclick: () => { state.show = !state.show; draw(); } },
      state.show ? "◌ Ocultar la clave" : "◉ Mostrar la clave");
    body.replaceChildren(
      tabBar,
      h("div.card",
        osPick,
        h("ol.steps",
          ...installSteps(info, state),
          h("li", h("strong", `Conecta ${tab.label}. `), tab.where, block.el, h("div.row", toggle,
            h("span.small.muted", "El botón «Copiar» copia el bloque con la clave de verdad, aunque esté oculta.")),
          h("p.small", tab.after)),
        ),
        h("div.alert.alert-info", badge("info", "Pruébalo: pídele a tu IA «Enséñame qué apps tengo en mi servidor».")),
        h("div.alert.alert-info", badge("info", "La conexión se llama «dypai-box»."),
          h("p", "Si tenías conectado el DYPAI de la nube (una conexión llamada «dypai»), puedes quitarlo:"),
          codeBlock(() => "claude mcp remove dypai").el,
          h("p.small.muted", "En Claude Desktop, Cursor o Codex: borra el bloque «dypai» del mismo fichero donde pegaste el nuevo.")),
      ),
      h("div.card",
        h("h2", "La clave de tu IA"),
        h("p", "Es como una contraseña: quien la tenga puede cambiar todas tus apps. No la compartas."),
        h("p", "Si crees que alguien la ha visto, cámbiala. Después tendrás que volver a pegar el bloque de arriba en tu IA."),
        h("button.btn.danger", {
          type: "button",
          onclick: async () => {
            const yes = await confirmDialog({
              title: "¿Cambiar la clave?",
              text: ["La clave actual dejará de funcionar ahora mismo.", "Tu IA no podrá tocar tus apps hasta que pegues otra vez el bloque nuevo."],
              yes: "Sí, cambiar la clave", danger: true,
            });
            if (!yes) return;
            try {
              info = await api("POST", "/panel/api/token/rotate");
              state.show = false;
              draw();
              toast("Clave cambiada. Pega el bloque nuevo en tu IA.");
            } catch (e) { body.prepend(errorBox(e, "No se ha podido cambiar la clave.")); }
          },
        }, "⟳ Cambiar la clave"),
      ),
    );
  };
  draw();
  main.replaceChildren(
    h("h1", "Conectar tu IA"),
    h("p", "Así tu Claude (u otra IA) puede crear y cambiar tus apps. Se hace una vez, en tu ordenador, en tres pasos."),
    body,
  );
}
