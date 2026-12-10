// «Versiones y copias», «Mudanza desde DYPAI» and «Ayuda».
import { api, h, badge, appPicker, pickApp, codeBlock, confirmDialog, copyButton, errorBox, humanBytes, humanDate, loading, toast } from "./ui.js";

const slugOf = (app) => `/v1/apps/${encodeURIComponent(app)}`;

// ─── Versiones y copias ──────────────────────────────────────────────────────

function backupCard() {
  return h("div.card",
    h("h2", "Copias de seguridad"),
    h("p", "La copia guarda todo el servidor: los datos de todas las apps, los usuarios, los ficheros y las claves. Se hace desde el servidor (por seguridad, este panel no puede descargarla):"),
    h("ol.steps",
      h("li", "Entra en el servidor y ve a la carpeta de DYPAI:", codeBlock(() => "cd /opt/dypai/selfhost").el),
      h("li", "Haz una copia ahora:", codeBlock(() => "./dypai backup").el, h("p.small.muted", "Queda en la carpeta backups/. Guárdala como una contraseña: lleva las llaves de todo.")),
      h("li", "O deja una copia diaria automática (a las 3:30):", codeBlock(() => "./dypai backup schedule 03:30").el)),
    h("p.small.muted", "Para guardarlas también fuera del servidor, mira «Copias de seguridad» en el README. O pídeselo a tu Claude: «ayúdame a programar copias diarias de mi servidor»."));
}

export async function versionsScreen(main, { params, go }) {
  main.replaceChildren(h("h1", "Versiones y copias"), loading());
  const apps = await api("GET", "/v1/apps");
  if (!apps.length) {
    main.replaceChildren(h("h1", "Versiones y copias"), h("div.card", h("p", "Todavía no tienes apps.")), backupCard());
    return;
  }
  const app = pickApp(apps, params[0]);
  const list = h("div.card", loading());
  const reload = async () => {
    try {
      const versions = await api("GET", `${slugOf(app)}/versions`);
      if (!versions.length) {
        list.replaceChildren(h("h2", `Versiones de ${app}`), h("p", badge("info", "Todavía no hay versiones. Se guarda una cada vez que tu IA cambia la app.")));
        return;
      }
      const latest = versions[0].n;
      list.replaceChildren(
        h("h2", `Versiones de ${app}`),
        h("p.small.muted", "Cada vez que tu IA cambia la app se guarda una versión. Volver a una versión cambia el código de la app; los datos (clientes, pedidos…) no se tocan."),
        h("table.table",
          h("thead", h("tr", h("th", "Nº"), h("th", "Fecha"), h("th", "Qué cambió"), h("th", "Tamaño"), h("th", h("span.offscreen", "Acciones")))),
          h("tbody", versions.map((v) => h("tr",
            h("td", h("strong", String(v.n))),
            h("td", humanDate(v.created_at)),
            h("td", v.message || "—"),
            h("td", humanBytes(Number(v.size_bytes))),
            h("td", v.n === latest ? badge("ok", "La actual") : h("button.btn.small.secondary", {
              type: "button",
              onclick: async (e) => {
                const yes = await confirmDialog({
                  title: `¿Volver a la versión ${v.n}?`,
                  text: [`La app ${app} volverá a funcionar como en la versión ${v.n} (${humanDate(v.created_at)}).`,
                    "Se guarda como una versión nueva: podrás volver a la de ahora si quieres. Los datos no se tocan."],
                  yes: `Sí, volver a la ${v.n}`,
                });
                if (!yes) return;
                e.target.disabled = true;
                try {
                  const r = await api("POST", `${slugOf(app)}/restore`, { n: v.n });
                  toast(`Hecho: ahora es la versión ${r.version}`);
                  reload();
                } catch (ex) {
                  list.prepend(errorBox(ex, "No se ha podido volver a esa versión. No se ha cambiado nada."));
                  e.target.disabled = false;
                }
              },
            }, "↺ Volver a esta versión"))))),
        ));
    } catch (e) {
      if (e.status !== 401) list.replaceChildren(errorBox(e, "No se han podido cargar las versiones."));
    }
  };
  main.replaceChildren(
    h("div.row.between", h("h1", "Versiones y copias"), appPicker(apps, app, (a) => go(`#/versiones/${encodeURIComponent(a)}`))),
    list, backupCard());
  await reload();
}

// ─── Mudanza desde DYPAI cloud ───────────────────────────────────────────────

const STEPS = [
  ["download", "Descargar la app de DYPAI"],
  ["verify", "Comprobar el fichero"],
  ["database", "Copiar los datos"],
  ["register", "Poner la app en marcha"],
];

function progress(job) {
  const idx = job.state === "done" ? STEPS.length : Math.max(0, STEPS.findIndex(([k]) => k === job.step));
  return h("ol.progress", STEPS.map(([, label], i) => {
    let b;
    if (i < idx) b = badge("ok", "Hecho");
    else if (i === idx && job.state === "running") b = badge("busy", "En curso…");
    else if (i === idx && job.state === "failed") b = badge("bad", "Ha fallado");
    else b = badge("todo", "Pendiente");
    return h("li", h("span", label), b);
  }));
}

export async function moveScreen(main) {
  const code = h("input", { id: "move-code", type: "password", autocomplete: "off", spellcheck: "false", placeholder: "dypai-move-…" });
  const status = h("div");
  const button = h("button.btn", { type: "submit" }, "Empezar la mudanza");
  let timer = null;
  const watch = (id) => {
    const tick = async () => {
      try {
        const job = await api("GET", `/v1/import-cloud/${id}`);
        const parts = [progress(job)];
        if (job.state === "done") {
          parts.unshift(h("div.alert.alert-ok", badge("ok", `Tu app «${job.app}» ya está en tu servidor.`), h("p", "Pruébala: ", h("a", { href: job.web, target: "_blank", rel: "noopener" }, job.web, " ↗"))));
          parts.push(h("p.small.muted", "Mientras pruebas, la app sigue funcionando en la nube. El día del cambio, prepara otra mudanza, pega el código nuevo aquí y justo después apunta tu dominio a este servidor."));
          button.disabled = false;
        } else if (job.state === "failed") {
          parts.unshift(errorBox({ message: job.error }, "La mudanza no se ha completado. Tu servidor no ha cambiado."));
          button.disabled = false;
        } else timer = setTimeout(tick, 2000);
        parts.push(h("details", h("summary", "Ver el detalle"), h("pre.code.small", (job.log || []).join("\n"))));
        status.replaceChildren(...parts);
      } catch (e) {
        if (e.status === 401) return;
        status.replaceChildren(errorBox(e, "No se puede ver el progreso. Si el servidor se ha reiniciado, vuelve a empezar con el mismo código."));
        button.disabled = false;
      }
    };
    tick();
  };
  main.replaceChildren(
    h("h1", "Mudanza desde DYPAI cloud"),
    h("p", "Trae una app que tienes en DYPAI cloud: datos, usuarios (siguen entrando con su contraseña), claves, ficheros y la web."),
    h("form.card", {
      onsubmit: async (e) => {
        e.preventDefault();
        const v = code.value.trim();
        if (!/^dypai-move-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v)) {
          status.replaceChildren(h("p", badge("warn", "Eso no parece un código de mudanza. Empieza por «dypai-move-»: cópialo otra vez de DYPAI.")));
          return;
        }
        clearTimeout(timer);
        button.disabled = true;
        status.replaceChildren(loading("Empezando…"));
        try {
          const job = await api("POST", "/v1/import-cloud", { code: v });
          code.value = "";
          watch(job.id);
        } catch (ex) {
          status.replaceChildren(errorBox(ex, ex.status === 409 ? "Ya hay otra mudanza en marcha. Espera a que termine." : "No se ha podido empezar la mudanza."));
          button.disabled = false;
        }
      },
    },
      h("ol.steps",
        h("li", "En DYPAI, entra en tu app, ve a ", h("strong", "«Llevarte tu app»"), " y pulsa ", h("strong", "«Preparar mudanza»"), "."),
        h("li", "En unos minutos te sale un ", h("strong", "código de mudanza"), " (empieza por dypai-move-). Vale 7 días. Trátalo como una contraseña."),
        h("li", "Pégalo aquí:")),
      h("label.field", h("span", "Código de mudanza"), code),
      button),
    status,
  );
}

// ─── Ayuda ───────────────────────────────────────────────────────────────────

const PHRASES = [
  ["Para empezar", ["Enséñame qué apps tengo en mi servidor.", "Explícame qué hace la app tienda, sin tecnicismos."]],
  ["Cambiar tu app", [
    "En la app tienda, añade un formulario de contacto que guarde los mensajes y enséñamelos en una lista.",
    "Cambia el color principal de la web de tienda a verde y publícala.",
    "Añade a tienda una página con mis horarios y mi teléfono.",
  ]],
  ["Conectar servicios", [
    "Quiero que tienda conteste preguntas de los clientes con IA. Dime qué clave necesito y dónde la saco.",
    "Conecta Stripe a tienda para poder cobrar.",
    "Activa «Entrar con Google» en tienda.",
  ]],
  ["Si algo va mal", [
    "Algo no funciona en tienda: mira qué pasa y arréglalo.",
    "Deshaz el último cambio de tienda.",
    "¿Cuántos usuarios se han registrado en tienda esta semana?",
  ]],
];

export async function helpScreen(main) {
  main.replaceChildren(
    h("h1", "Ayuda"),
    h("p", "Tu Claude hace el trabajo; tú le dices lo que quieres, como a una persona. Si todavía no lo has conectado, ve a ", h("a", { href: "#/conectar" }, "Conectar tu IA"), "."),
    ...PHRASES.map(([title, list]) => h("div.card",
      h("h2", title),
      h("ul.phrases", list.map((p) => h("li", h("span", `«${p}»`), copyButton(p)))))),
    h("div.card",
      h("h2", "Cosas útiles"),
      h("ul",
        h("li", "Tu IA nunca te pedirá que escribas comandos; solo decisiones y, a veces, la clave de un servicio."),
        h("li", "Cada cambio queda guardado como una versión: siempre puedes volver atrás en ", h("a", { href: "#/versiones" }, "Versiones y copias"), "."),
        h("li", "Si pierdes la contraseña de este panel, en el servidor: ", h("code", "./dypai panel password"), "."),
        h("li", "Para comprobar que tu dominio y los certificados están bien, en el servidor: ", h("code", "./dypai doctor"), "."))),
  );
}
