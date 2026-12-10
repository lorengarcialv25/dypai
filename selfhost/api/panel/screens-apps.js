// «Mis apps»: the list with status, sizes and last version, and «Crear app».
import { api, h, badge, humanBytes, humanDate, errorBox, loading, toast } from "./ui.js";

const NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

function nameProblem(name) {
  if (!name) return "Escribe un nombre.";
  if (name.length < 3) return "Mínimo 3 caracteres.";
  if (name.length > 32) return "Máximo 32 caracteres.";
  if (!/^[a-z]/.test(name)) return "Tiene que empezar por una letra.";
  if (/[^a-z0-9-]/.test(name)) return "Solo letras minúsculas sin acentos, números y guiones (-).";
  if (name.endsWith("-")) return "No puede terminar en guion.";
  return NAME_RE.test(name) ? null : "Nombre no válido.";
}

function createForm(onCreated) {
  const input = h("input", { id: "new-app-name", autocomplete: "off", spellcheck: "false", maxlength: "32", placeholder: "por ejemplo: tienda" });
  const hint = h("p.small.muted", "Será la dirección de la web: ", h("strong", "nombre.tudominio"), ". Letras minúsculas, números y guiones.");
  const msg = h("div");
  const button = h("button.btn", { type: "submit" }, "Crear app");
  input.addEventListener("input", () => {
    input.value = input.value.toLowerCase().replace(/\s+/g, "-");
    const p = input.value ? nameProblem(input.value) : null;
    msg.replaceChildren(p ? h("p.small", badge("warn", p)) : "");
  });
  const form = h("form.card", {
    onsubmit: async (e) => {
      e.preventDefault();
      const name = input.value.trim();
      const p = nameProblem(name);
      if (p) { msg.replaceChildren(h("p.small", badge("warn", p))); input.focus(); return; }
      button.disabled = true;
      msg.replaceChildren(loading("Creando la app… (tarda unos segundos)"));
      try {
        const r = await api("POST", "/panel/api/apps", { name });
        const parts = [h("p", badge("ok", `La app «${r.app}» está creada.`)), h("p", "Su web: ", h("a", { href: r.web, target: "_blank", rel: "noopener" }, r.web))];
        if (r.dns && r.dns.length) {
          parts.push(h("p", "Para que se vea en Internet, crea en el panel de tu dominio dos registros de tipo A que apunten a la IP de este servidor:"),
            h("ul", r.dns.map((d) => h("li", h("code", d)))));
        }
        msg.replaceChildren(h("div.alert.alert-ok", parts));
        input.value = "";
        toast(`App «${r.app}» creada`);
        onCreated();
      } catch (ex) {
        msg.replaceChildren(errorBox(ex));
      } finally {
        button.disabled = false;
      }
    },
  },
    h("h2", "Crear una app"),
    h("label.field", h("span", "Nombre de la app"), input),
    hint,
    msg,
    button,
  );
  return form;
}

function appCard(a) {
  const status = a.status === "ok" ? badge("ok", "Funciona") : badge("bad", "No responde");
  return h("article.card.app-card",
    h("div.row.between",
      h("h3", a.app),
      status),
    h("p", h("a", { href: a.web, target: "_blank", rel: "noopener" }, a.web, " ↗")),
    (a.own_webs || []).map((u) => h("p", h("a", { href: u, target: "_blank", rel: "noopener" }, u, " ↗"), " ", h("span.small.muted", "(tu dominio)"))),
    h("dl.facts",
      h("dt", "Tamaño"), h("dd", `${humanBytes(a.db_bytes)} de datos · ${humanBytes(a.files_bytes)} de ficheros`),
      h("dt", "Última versión"), h("dd", a.version ? `nº ${a.version} · ${humanDate(a.version_at)}` : "todavía ninguna (se crea la primera vez que tu IA la edita)"),
      h("dt", "Creada"), h("dd", humanDate(a.created_at))),
    h("div.row",
      h("a.btn.small.secondary", { href: `#/dominio/${encodeURIComponent(a.app)}` }, "Conectar tu dominio"),
      h("a.btn.small.secondary", { href: `#/servicios/${encodeURIComponent(a.app)}` }, "Servicios y claves"),
      h("a.btn.small.secondary", { href: `#/versiones/${encodeURIComponent(a.app)}` }, "Versiones")),
    a.status !== "ok" ? h("p.small.muted", "Si sigue sin responder en unos minutos, en el servidor ejecuta ", h("code", "./dypai status"), " o pídele a tu Claude que lo mire.") : null,
  );
}

export async function appsScreen(main) {
  const list = h("div.grid", { id: "apps-list" }, loading("Mirando tus apps…"));
  const reload = async () => {
    try {
      const apps = await api("GET", "/panel/api/apps");
      list.replaceChildren(...(apps.length
        ? apps.map(appCard)
        : [h("div.card.empty", h("p", "Todavía no tienes apps."), h("p.muted", "Crea la primera con el formulario de abajo."))]));
    } catch (e) {
      if (e.status === 401) return;
      list.replaceChildren(errorBox(e, "No se han podido cargar tus apps."));
    }
  };
  main.replaceChildren(
    h("div.row.between", h("h1", "Mis apps"), h("button.btn.small.secondary", { type: "button", onclick: reload }, "↻ Actualizar")),
    list,
    createForm(reload),
  );
  await reload();
}
