// «Servicios de una app»: keys of its services (credentials), named secrets
// and «Entrar con Google». Values go in, never come back (the API has no way
// to read them).
import { api, h, badge, appPicker, pickApp, codeBlock, confirmDialog, errorBox, humanDate, loading, toast } from "./ui.js";

const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CRED_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,79}$/;

const slugOf = (app) => `/v1/apps/${encodeURIComponent(app)}`;

function savedList(app, data, types, reload) {
  const typeName = (t) => (types.find((x) => x.type === t) || {}).name || t;
  const del = (kind, name) => async () => {
    const yes = await confirmDialog({
      title: `¿Borrar «${name}»?`,
      text: ["Lo que use esta clave en la app dejará de funcionar hasta que guardes otra.", "No se puede deshacer."],
      yes: "Sí, borrar", danger: true,
    });
    if (!yes) return;
    try {
      await api("DELETE", `${slugOf(app)}/${kind}?name=${encodeURIComponent(name)}`);
      toast(`«${name}» borrada`);
      reload();
    } catch (e) { toast(e.message, "bad"); }
  };
  const rows = [
    ...data.credentials.filter((c) => !/_oauth$/.test(c.type)).map((c) => h("tr",
      h("td", h("strong", c.name)), h("td", typeName(c.type)), h("td", humanDate(c.updated_at || c.created_at)),
      h("td", h("button.btn.small.danger-outline", { type: "button", onclick: del("credentials", c.name), "aria-label": `Borrar ${c.name}` }, "✕ Borrar")))),
    ...data.secrets.map((s) => h("tr",
      h("td", h("strong", s.name)), h("td", "Valor secreto"), h("td", humanDate(s.updated_at || s.created_at)),
      h("td", h("button.btn.small.danger-outline", { type: "button", onclick: del("secrets", s.name), "aria-label": `Borrar ${s.name}` }, "✕ Borrar")))),
  ];
  return h("div.card",
    h("h2", "Claves guardadas"),
    h("p.small.muted", "Solo se ven los nombres. Las claves están cifradas: nadie puede volver a leerlas, ni desde aquí ni desde tu IA. Para cambiar una, guárdala otra vez con el mismo nombre."),
    rows.length
      ? h("table.table", h("thead", h("tr", h("th", "Nombre"), h("th", "Servicio"), h("th", "Guardada"), h("th", h("span.offscreen", "Acciones")))), h("tbody", rows))
      : h("p", badge("info", "Esta app no tiene claves guardadas todavía.")),
  );
}

function credentialForm(app, types, reload) {
  const usable = types.filter((t) => !t.oauth2 && t.type !== "custom").sort((a, b) => a.name.localeCompare(b.name, "es"));
  const typeSel = h("select", { id: "cred-type" }, h("option", { value: "" }, "Elige un servicio…"), usable.map((t) => h("option", { value: t.type }, t.name)));
  const nameInput = h("input", { id: "cred-name", autocomplete: "off", spellcheck: "false", maxlength: "80" });
  const fieldsBox = h("div");
  const msg = h("div");
  let inputs = {};
  typeSel.addEventListener("change", () => {
    const t = usable.find((x) => x.type === typeSel.value);
    inputs = {};
    msg.replaceChildren();
    if (!t) { fieldsBox.replaceChildren(); return; }
    if (!nameInput.value || usable.some((x) => x.type === nameInput.value)) nameInput.value = t.type;
    fieldsBox.replaceChildren(
      t.description ? h("p.small.muted", t.description) : null,
      ...t.fields.map((f) => {
        const el = f.options
          ? h("select", { name: f.name }, h("option", { value: "" }, "—"), f.options.map((o) => h("option", { value: o }, o)))
          : h("input", { name: f.name, type: f.secret ? "password" : "text", autocomplete: f.secret ? "new-password" : "off", spellcheck: "false", placeholder: f.placeholder || "" });
        inputs[f.name] = { el, f };
        return h("label.field", h("span", f.label, f.required ? " *" : h("span.muted", " (opcional)")), el,
          f.description ? h("span.small.muted", f.description) : null);
      }));
  });
  const button = h("button.btn", { type: "submit" }, "Guardar clave");
  return h("form.card", {
    onsubmit: async (e) => {
      e.preventDefault();
      const t = usable.find((x) => x.type === typeSel.value);
      if (!t) { msg.replaceChildren(h("p", badge("warn", "Elige primero qué servicio quieres conectar."))); return; }
      const name = nameInput.value.trim();
      if (!CRED_NAME_RE.test(name)) { msg.replaceChildren(h("p", badge("warn", "El nombre solo puede tener letras, números, espacios, puntos, guiones y _ ."))); return; }
      const data = {};
      for (const [k, { el, f }] of Object.entries(inputs)) {
        const v = el.value.trim();
        if (f.required && !v) { msg.replaceChildren(h("p", badge("warn", `Falta «${f.label}».`))); el.focus(); return; }
        if (v) data[k] = v;
      }
      button.disabled = true;
      try {
        const r = await api("POST", `${slugOf(app)}/credentials`, { name, type: t.type, data });
        for (const { el } of Object.values(inputs)) el.value = "";
        msg.replaceChildren(h("div.alert.alert-ok", badge("ok", `Guardada como «${r.name}». Dile a tu IA: «usa la clave ${r.name} en la app ${app}».`)));
        reload();
      } catch (ex) {
        msg.replaceChildren(errorBox(ex, "No se ha podido guardar la clave. Revisa los campos."));
      } finally { button.disabled = false; }
    },
  },
    h("h2", "Añadir la clave de un servicio"),
    h("p.small.muted", "Por ejemplo OpenAI, Stripe, Resend… El servicio te da la clave en su web (tu IA te puede decir dónde)."),
    h("label.field", h("span", "Servicio"), typeSel),
    h("label.field", h("span", "Nombre para reconocerla"), nameInput),
    fieldsBox, msg, button);
}

function secretForm(app, reload) {
  const name = h("input", { id: "secret-name", autocomplete: "off", spellcheck: "false", placeholder: "MI_API_KEY", maxlength: "64" });
  const value = h("input", { id: "secret-value", type: "password", autocomplete: "new-password" });
  const msg = h("div");
  return h("form.card", {
    onsubmit: async (e) => {
      e.preventDefault();
      const n = name.value.trim();
      if (!SECRET_NAME_RE.test(n)) { msg.replaceChildren(h("p", badge("warn", "Nombre: letras sin acentos, números y _ ; que empiece por una letra (por ejemplo MI_API_KEY)."))); return; }
      if (!value.value) { msg.replaceChildren(h("p", badge("warn", "Escribe el valor."))); return; }
      try {
        await api("POST", `${slugOf(app)}/secrets`, { name: n, value: value.value });
        value.value = "";
        msg.replaceChildren(h("div.alert.alert-ok", badge("ok", `Guardado. La app lo usa como \${secrets.${n}}.`)));
        reload();
      } catch (ex) { msg.replaceChildren(errorBox(ex, "No se ha podido guardar.")); }
    },
  },
    h("h2", "Guardar un valor secreto suelto"),
    h("p.small.muted", "Para servicios que no están en la lista: un nombre y su valor."),
    h("div.row", h("label.field.grow", h("span", "Nombre"), name), h("label.field.grow", h("span", "Valor"), value)),
    msg, h("button.btn", { type: "submit" }, "Guardar valor"));
}

function googleCard(app, auth, reload) {
  const google = (auth.providers || []).find((p) => p.provider === "google");
  const on = !!(google && google.enabled);
  const uri = auth.callback_urls.google;
  const id = h("input", { id: "google-id", autocomplete: "off", spellcheck: "false", placeholder: "123…apps.googleusercontent.com" });
  const secret = h("input", { id: "google-secret", type: "password", autocomplete: "new-password", placeholder: "GOCSPX-…" });
  const msg = h("div");
  return h("form.card", {
    onsubmit: async (e) => {
      e.preventDefault();
      if (!id.value.trim() || !secret.value.trim()) { msg.replaceChildren(h("p", badge("warn", "Pega los dos datos: el ID de cliente y el secreto."))); return; }
      try {
        await api("POST", `${slugOf(app)}/auth/google`, { client_id: id.value.trim(), client_secret: secret.value.trim(), enabled: true });
        id.value = ""; secret.value = "";
        toast("«Entrar con Google» activado");
        reload();
      } catch (ex) { msg.replaceChildren(errorBox(ex, "No se ha podido activar.")); }
    },
  },
    h("div.row.between", h("h2", "Entrar con Google"), on ? badge("ok", "Activado") : badge("todo", "Desactivado")),
    h("ol.steps",
      h("li", "Entra en ", h("a", { href: "https://console.cloud.google.com/apis/credentials", target: "_blank", rel: "noopener" }, "la consola de Google Cloud ↗"),
        " (la primera vez te pedirá rellenar la «pantalla de consentimiento»: basta con el nombre de la app y tu correo)."),
      h("li", "Pulsa ", h("strong", "Crear credenciales → ID de cliente de OAuth → Aplicación web"), "."),
      h("li", "En ", h("strong", "URIs de redirección autorizados"), " pega esta dirección y guarda:", codeBlock(() => uri).el),
      h("li", "Copia el ", h("strong", "ID de cliente"), " y el ", h("strong", "secreto del cliente"), " y pégalos aquí:")),
    h("label.field", h("span", "ID de cliente"), id),
    h("label.field", h("span", "Secreto del cliente"), secret),
    msg,
    h("div.row",
      h("button.btn", { type: "submit" }, on ? "Guardar datos nuevos" : "Activar"),
      on ? h("button.btn.secondary", {
        type: "button",
        onclick: async () => {
          if (!(await confirmDialog({ title: "¿Quitar «Entrar con Google»?", text: "Los usuarios no podrán entrar con Google hasta que lo actives otra vez.", yes: "Sí, quitarlo", danger: true }))) return;
          try { await api("POST", `${slugOf(app)}/auth/google`, { enabled: false }); toast("«Entrar con Google» quitado"); reload(); } catch (ex) { toast(ex.message, "bad"); }
        },
      }, "Quitar") : null));
}

export async function servicesScreen(main, { params, go }) {
  main.replaceChildren(h("h1", "Servicios de una app"), loading());
  const apps = await api("GET", "/v1/apps");
  if (!apps.length) {
    main.replaceChildren(h("h1", "Servicios de una app"), h("div.card", h("p", "Primero crea una app en ", h("a", { href: "#/apps" }, "Mis apps"), ".")));
    return;
  }
  const app = pickApp(apps, params[0]);
  const body = h("div", loading());
  const reload = async () => {
    try {
      const [credentials, secrets, types, auth] = await Promise.all([
        api("GET", `${slugOf(app)}/credentials`), api("GET", `${slugOf(app)}/secrets`),
        api("GET", `${slugOf(app)}/credentials/types`), api("GET", `${slugOf(app)}/auth`),
      ]);
      body.replaceChildren(
        savedList(app, { credentials, secrets }, types, reload),
        credentialForm(app, types, reload),
        googleCard(app, auth, reload),
        secretForm(app, reload));
    } catch (e) {
      if (e.status !== 401) body.replaceChildren(errorBox(e, "No se han podido cargar los servicios de esta app."));
    }
  };
  main.replaceChildren(
    h("div.row.between", h("h1", "Servicios de una app"), appPicker(apps, app, (a) => go(`#/servicios/${encodeURIComponent(a)}`))),
    h("p", "Las claves que tu app usa para hablar con otros servicios: inteligencia artificial, pagos, correo, entrar con Google…"),
    body);
  await reload();
}
