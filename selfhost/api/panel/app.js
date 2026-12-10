// DYPAI panel: login, layout and the screens' router (#/apps, #/conectar…).
import { api, h, setCsrf, setOnUnauthorized, errorBox, badge } from "./ui.js";
import { appsScreen } from "./screens-apps.js";
import { connectScreen } from "./screens-connect.js";
import { servicesScreen } from "./screens-app.js";
import { domainScreen } from "./screens-domain.js";
import { versionsScreen, moveScreen, helpScreen } from "./screens-more.js";

const root = document.getElementById("root");
let user = null;

const SCREENS = [
  { path: "apps", label: "Mis apps", icon: "▦", render: appsScreen },
  { path: "conectar", label: "Conectar tu IA", icon: "⚡", render: connectScreen },
  { path: "servicios", label: "Servicios de una app", icon: "🔑", render: servicesScreen },
  { path: "dominio", label: "Tu dominio", icon: "◎", render: domainScreen },
  { path: "versiones", label: "Versiones y copias", icon: "↺", render: versionsScreen },
  { path: "mudanza", label: "Mudanza desde DYPAI", icon: "⇥", render: moveScreen },
  { path: "ayuda", label: "Ayuda", icon: "?", render: helpScreen },
];

function showLogin(message) {
  user = null;
  setCsrf(null);
  const err = h("div");
  if (message) err.append(h("div.alert.alert-info", badge("info", message)));
  const userInput = h("input", { id: "login-user", name: "username", autocomplete: "username", required: true, value: "admin" });
  const passInput = h("input", { id: "login-pass", name: "password", type: "password", autocomplete: "current-password", required: true });
  const button = h("button.btn.wide", { type: "submit" }, "Entrar");
  const form = h("form.card.login", {
    onsubmit: async (e) => {
      e.preventDefault();
      button.disabled = true;
      err.replaceChildren();
      try {
        const r = await api("POST", "/panel/api/login", { user: userInput.value, password: passInput.value });
        setCsrf(r.csrf);
        user = r.user;
        if (!location.hash || location.hash === "#/") location.hash = "#/apps";
        render();
      } catch (ex) {
        err.replaceChildren(errorBox(ex));
        passInput.value = "";
        passInput.focus();
      } finally {
        button.disabled = false;
      }
    },
  },
    h("div.brand.center", h("span.logo", { "aria-hidden": "true" }, "D"), " DYPAI"),
    h("h1.center", "Entra en tu panel"),
    h("p.muted.center", "El usuario y la contraseña te salieron al instalar DYPAI en tu servidor."),
    err,
    h("label.field", h("span", "Usuario"), userInput),
    h("label.field", h("span", "Contraseña"), passInput),
    button,
    h("p.muted.small.center", "¿No la recuerdas? En el servidor: ", h("code", "./dypai panel password")),
  );
  root.replaceChildren(h("div.login-wrap", form));
  passInput.focus();
}

function layout(active) {
  const nav = h("nav.nav", { "aria-label": "Secciones" },
    SCREENS.map((s) => h(`a.nav-item${s.path === active ? ".active" : ""}`, { href: `#/${s.path}`, "aria-current": s.path === active ? "page" : null },
      h("span.nav-icon", { "aria-hidden": "true" }, s.icon), h("span", s.label))));
  const logout = h("button.btn.small.secondary", {
    type: "button",
    onclick: async () => {
      try { await api("POST", "/panel/api/logout"); } catch {}
      showLogin("Has salido del panel.");
    },
  }, "Salir");
  const main = h("section.content", { id: "content" });
  root.replaceChildren(
    h("header.top", h("div.brand", h("span.logo", { "aria-hidden": "true" }, "D"), " DYPAI"), h("div.row", h("span.muted.small", user || ""), logout)),
    h("div.shell", nav, main),
  );
  return main;
}

async function render() {
  if (!user) return;
  const [, path = "apps", ...rest] = (location.hash || "#/apps").replace(/^#/, "").split("/");
  const screen = SCREENS.find((s) => s.path === path) || SCREENS[0];
  const main = layout(screen.path);
  document.title = `${screen.label} · Panel de DYPAI`;
  try {
    await screen.render(main, { params: rest.map(decodeURIComponent), go: (p) => { location.hash = p; } });
  } catch (e) {
    if (e && e.status === 401) return;
    main.replaceChildren(h("h1", screen.label), errorBox(e, "No se ha podido cargar esta pantalla."));
  }
}

setOnUnauthorized(() => showLogin("Tu sesión ha terminado. Vuelve a entrar."));
window.addEventListener("hashchange", render);

(async () => {
  try {
    const s = await fetch("/panel/api/session", { credentials: "same-origin" });
    if (s.ok) {
      const d = await s.json();
      setCsrf(d.csrf);
      user = d.user;
      render();
      return;
    }
  } catch {}
  showLogin();
})();
