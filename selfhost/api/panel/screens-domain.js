// «Tu dominio»: put an app on the person's own domain (mitienda.com), step by
// step and in plain words: the domain → where they bought it → the records
// to create (and the old ones to delete) → «Comprobar». The server keeps the
// domain pending, and serves nothing for it, until it points here.
import { api, h, badge, appPicker, pickApp, confirmDialog, copyButton, errorBox, loading, toast } from "./ui.js";
import { PROVIDERS } from "./domain-providers.js";

const slugOf = (app) => `/v1/apps/${encodeURIComponent(app)}`;

/** The cleaning the server does (domains-core.ts), for the preview only. */
function cleanDomain(v) {
  return String(v || "").trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^\/+/, "").split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/\.+$/, "");
}
const isApexLike = (d) => d.split(".").length === 2 || /\.(com|org|nom|gob|edu|co)\.[a-z]{2}$/.test(d) && d.split(".").length === 3;
const siblingOf = (d) => (d.startsWith("www.") ? d.slice(4) : isApexLike(d) ? `www.${d}` : null);

/** "**bold** text" with {IP} filled in → nodes. */
function rich(text, ip) {
  return String(text).replace(/\{IP\}/g, ip).split(/\*\*/).map((part, i) => (i % 2 ? h("strong", part) : part));
}

function stepper(n) {
  const names = ["Tu dominio", "Dónde lo compraste", "Qué poner", "Comprobar"];
  return h("ol.stepper", { "aria-label": "Pasos" }, names.map((name, i) =>
    h(`li${i + 1 === n ? ".current" : i + 1 < n ? ".done" : ""}`, { "aria-current": i + 1 === n ? "step" : null },
      h("span.step-n", { "aria-hidden": "true" }, i + 1 < n ? "✓" : String(i + 1)), h("span", name))));
}

function stateBadge(d) {
  if (d.status === "active") return badge("ok", d.redirects_to ? "Activo: lleva a la principal" : "Activo");
  const v = d.last_check && d.last_check.verdict;
  if (v === "elsewhere" || v === "mixed") return badge("warn", "Apunta a otro sitio");
  return badge("todo", "Esperando a que apunte aquí");
}

/** What the domain points to right now, from the last check. */
function nowLine(d, ip) {
  const c = d.last_check;
  if (!c || !c.now) return null;
  const where = [c.now.cname ? `${c.now.cname}` : null, ...(c.now.a || []), ...(c.now.aaaa || [])].filter(Boolean);
  if (!where.length) return h("li", h("strong", d.host), ": todavía no apunta a ningún sitio. Tiene que apuntar a ", h("strong", ip), ".");
  if (c.verdict === "ok") return h("li", badge("ok", `${d.host} ya apunta a tu servidor.`));
  return h("li", "Ahora ", h("strong", d.host), " apunta a ", h("strong", where.join(", ")), c.cloud ? " (la nube de DYPAI)" : "", ". Tiene que apuntar a ", h("strong", ip), ".");
}

function recordsTable(domains, ip) {
  const rows = domains.map((d) => h("tr",
    h("td", h("strong", d.record.type)),
    h("td", h("code", d.record.name), " ", copyButton(d.record.name, "Copiar")),
    h("td", h("code", ip), " ", copyButton(ip, "Copiar")),
    h("td.small.muted", d.host)));
  return h("table.table.records",
    h("thead", h("tr", h("th", "Tipo"), h("th", "Nombre (o Host)"), h("th", "Valor (o Apunta a)"), h("th", "Para"))),
    h("tbody", rows));
}

function toDelete(domains) {
  const items = [];
  for (const d of domains) {
    for (const r of (d.last_check && d.last_check.remove) || []) {
      const cloud = d.last_check.cloud && (r.type === "CNAME" || r.type === "A");
      items.push(h("li", "Registro ", h("strong", r.type), " con nombre ", h("code", d.record.name), " que apunta a ", h("code", r.value), cloud ? " (es el de la nube de DYPAI)" : ""));
    }
  }
  return items;
}

function resultView(r, app) {
  const parts = [];
  for (const c of r.checks || []) {
    const kind = c.verdict === "ok" ? "ok" : c.verdict === "waiting" || c.verdict === "no_answer" ? "busy" : "warn";
    parts.push(h("p", badge(kind, c.message)));
    if (c.verdict === "ok" && c.https_ready === false) parts.push(h("p.small", badge("busy", "El candado de seguridad (HTTPS) tarda hasta un minuto en estar listo. Si no abre, espera un poco y recarga.")));
  }
  const main = r.domains.find((d) => d.main && d.status === "active");
  if (main) {
    parts.unshift(h("div.alert.alert-ok", badge("ok", "Listo: tu web ya funciona en "), " ", h("a.big-link", { href: main.url, target: "_blank", rel: "noopener" }, main.url, " ↗")));
  } else if ((r.checks || []).some((c) => c.verdict === "waiting")) {
    parts.push(h("p.small.muted", "No hace falta que te quedes aquí: tu servidor lo vuelve a comprobar solo cada pocos minutos y lo activa en cuanto apunte bien."));
  }
  if (r.warning) parts.push(h("p", badge("warn", r.warning)));
  return h("div", { id: "check-result" }, parts);
}

/** The wizard. `start` = {domain} to resume a pending one at step 2. */
function wizard(app, settings, onDone, start) {
  const box = h("div.card.wizard", { id: "domain-wizard" });
  let state = { step: start ? 2 : 1, domain: start ? start.domain : "", main: null, provider: null, data: start ? start.data : null };
  const ip = () => (state.data && state.data.server.ipv4) || "(la IP de tu servidor)";
  const group = () => {
    if (!state.data) return [];
    const mainHost = state.domain;
    const sib = siblingOf(mainHost);
    return state.data.domains.filter((d) => d.host === mainHost || d.host === sib || d.redirects_to === mainHost);
  };

  const render = () => {
    const body = [stepper(state.step)];
    if (state.step === 1) body.push(step1());
    if (state.step === 2) body.push(step2());
    if (state.step === 3) body.push(step3());
    if (state.step === 4) body.push(step4());
    box.replaceChildren(...body);
    const first = box.querySelector("input, button.provider, button.btn");
    if (first && state.step !== 4) first.focus();
  };

  function step1() {
    const input = h("input", { id: "domain-input", autocomplete: "off", spellcheck: "false", inputmode: "url", placeholder: "mitienda.com", value: state.domain });
    const preview = h("div", { id: "domain-preview" });
    const msg = h("div");
    const choice = h("div");
    const update = () => {
      const d = cleanDomain(input.value);
      msg.replaceChildren(); // an old error no longer applies to what is typed now
      const sib = d && d.includes(".") ? siblingOf(d) : null;
      preview.replaceChildren(d && d.includes(".") ? h("p.small", "Vamos a usar: ", h("strong", d), sib ? [" y ", h("strong", sib)] : "") : "");
      choice.replaceChildren();
      if (sib) {
        const opt = (host, label) => h("label.radio", h("input", { type: "radio", name: "main", value: host, checked: (state.main || d) === host, onchange: () => { state.main = host; } }), h("span", h("strong", host), " ", label));
        choice.replaceChildren(h("fieldset.choice", h("legend", "¿Con qué dirección quieres que se vea tu web?"),
          opt(d, "(la que has escrito)"), opt(sib, ""),
          h("p.small.muted", "La otra llevará a esta automáticamente.")));
      }
    };
    input.addEventListener("input", () => { state.main = null; update(); });
    update();
    return h("form", {
      onsubmit: async (e) => {
        e.preventDefault();
        const d = cleanDomain(input.value);
        if (!d) { msg.replaceChildren(h("p", badge("warn", "Escribe tu dominio, por ejemplo mitienda.com."))); return; }
        const main = state.main && state.main !== d ? (state.main.startsWith("www.") ? "www" : "apex") : undefined;
        const btn = e.target.querySelector("button[type=submit]");
        btn.disabled = true;
        msg.replaceChildren(loading("Mirando tu dominio en Internet…"));
        try {
          const r = await api("POST", `${slugOf(app)}/domains`, { domain: input.value, main });
          state = { ...state, step: 2, domain: r.main, data: r };
          render();
        } catch (ex) { msg.replaceChildren(errorBox(ex)); btn.disabled = false; }
      },
    },
      h("h2", "¿Cuál es tu dominio?"),
      h("p", "El nombre que compraste para tu web, por ejemplo ", h("strong", "mitienda.com"), ". Si lo pegas con ", h("code", "https://"), " o con barras, no pasa nada: lo limpiamos."),
      h("label.field", h("span", "Tu dominio"), input), preview, choice, msg,
      h("div.row", h("button.btn", { type: "submit" }, "Siguiente →"), h("button.btn.secondary", { type: "button", onclick: onDone }, "Cancelar")));
  }

  function step2() {
    return h("div",
      h("h2", "¿Dónde compraste tu dominio?"),
      h("p", "Elige la empresa. Te diremos exactamente dónde tocar."),
      h("div.providers", { role: "list" }, PROVIDERS.map((p) => h("button.provider", {
        type: "button", role: "listitem", "data-provider": p.id,
        onclick: () => { state.provider = p.id; state.step = 3; render(); },
      }, h("span.provider-mark", { "aria-hidden": "true" }, p.mark), h("span", p.name)))),
      h("div.row", h("button.btn.secondary", { type: "button", onclick: () => { state.step = 1; render(); } }, "← Atrás")));
  }

  function step3() {
    const p = PROVIDERS.find((x) => x.id === state.provider) || PROVIDERS[PROVIDERS.length - 1];
    const g = group();
    const del = toDelete(g);
    const now = g.map((d) => nowLine(d, ip())).filter(Boolean);
    return h("div",
      h("h2", `Qué poner en ${p.id === "other" ? "el panel de tu dominio" : p.name}`),
      now.length ? h("div.alert.alert-info", h("p", h("strong", "Ahora mismo:")), h("ul", now)) : null,
      h("ol.steps", p.steps.map((s) => h("li", rich(s, ip())))),
      p.help ? h("p.small", "Ayuda oficial de ", p.name, ": ", h("a", { href: p.help, target: "_blank", rel: "noopener" }, "abrir su guía ↗")) : null,
      h("h3", "Los registros que tienes que crear"),
      recordsTable(g, ip()),
      h("p.small.muted", "Si te pide «TTL», deja el que venga. ", h("strong", "@"), " significa «el dominio tal cual» (en algunos paneles se deja vacío)."),
      del.length ? h("div.alert.alert-bad", h("p", badge("warn", "Borra también estos registros viejos (si no, no funcionará):")), h("ul", del)) : null,
      h("div.alert.alert-info",
        h("p", badge("info", "Si tu dominio también recibe correo, NO toques los registros MX ni ningún otro: solo los de nombre @ y www.")),
        h("p.small", "No añadas registros de tipo AAAA. Si ya hay alguno con nombre @ o www, bórralo: hace que el candado de seguridad falle.")),
      h("div.row",
        h("button.btn", { type: "button", onclick: () => { state.step = 4; render(); runCheck(); } }, "Ya lo he hecho: Comprobar"),
        h("button.btn.secondary", { type: "button", onclick: () => { state.step = 2; render(); } }, "← Otra empresa")));
  }

  let resultBox = null;
  function step4() {
    resultBox = h("div", loading("Preguntando a Internet adónde apunta tu dominio…"));
    return h("div",
      h("h2", "Comprobar"),
      resultBox,
      h("div.row",
        h("button.btn", { type: "button", id: "check-again", onclick: runCheck }, "↻ Comprobar otra vez"),
        h("button.btn.secondary", { type: "button", onclick: () => { state.step = 3; render(); } }, "← Ver qué poner"),
        h("button.btn.secondary", { type: "button", onclick: onDone }, "Terminar")));
  }
  async function runCheck() {
    if (!resultBox) return;
    resultBox.replaceChildren(loading("Preguntando a Internet adónde apunta tu dominio…"));
    try {
      const r = await api("POST", `${slugOf(app)}/domains/check`, { domain: state.domain });
      state.data = r;
      resultBox.replaceChildren(resultView(r, app));
      if (r.activated && r.activated.length) toast("Tu dominio ya funciona");
    } catch (ex) { resultBox.replaceChildren(errorBox(ex, "No se ha podido comprobar. Vuelve a intentarlo en un momento.")); }
  }

  render();
  return box;
}

function domainList(app, data, reload, openWizard) {
  if (!data.domains.length) {
    return h("div.card.empty",
      h("p", "Ahora tu app está en ", h("a", { href: data.web, target: "_blank", rel: "noopener" }, data.web), "."),
      h("p.muted", "¿Tienes un dominio propio, como mitienda.com? Conéctalo y tu web se verá también ahí."));
  }
  const mains = data.domains.filter((d) => d.main);
  return h("div.grid", mains.map((d) => {
    const pair = data.domains.filter((x) => x.redirects_to === d.host);
    const active = d.status === "active";
    return h("article.card.domain-card",
      h("div.row.between", h("h3", d.host), stateBadge(d)),
      active ? h("p", h("a", { href: d.url, target: "_blank", rel: "noopener" }, d.url, " ↗")) : h("p.small", d.last_check ? d.last_check.message : "Todavía no lo hemos comprobado."),
      pair.map((x) => h("p.small", stateBadge(x), " ", h("strong", x.host), " lleva a ", d.host)),
      h("div.row",
        active ? null : h("button.btn.small", { type: "button", onclick: () => openWizard({ domain: d.host, data }) }, "Ver qué poner y comprobar"),
        h("button.btn.small.secondary", {
          type: "button",
          onclick: async (e) => {
            e.target.disabled = true;
            try {
              const r = await api("POST", `${slugOf(app)}/domains/check`, { domain: d.host });
              const c = (r.checks || []).find((x) => x.host === d.host);
              toast(c ? c.message : "Comprobado", c && c.verdict === "ok" ? "ok" : "warn");
              reload();
            } catch (ex) { toast(ex.message, "bad"); e.target.disabled = false; }
          },
        }, "↻ Comprobar"),
        h("button.btn.small.danger-outline", {
          type: "button", "aria-label": `Quitar ${d.host}`,
          onclick: async () => {
            const yes = await confirmDialog({
              title: `¿Quitar ${d.host}?`,
              text: [`Tu web dejará de verse en ${d.host}${pair.length ? ` y ${pair.map((x) => x.host).join(", ")}` : ""}.`, `Seguirá funcionando en ${data.web}.`],
              yes: "Sí, quitarlo", danger: true,
            });
            if (!yes) return;
            try { await api("DELETE", `${slugOf(app)}/domains?domain=${encodeURIComponent(d.host)}`); toast(`${d.host} quitado`); reload(); }
            catch (ex) { toast(ex.message, "bad"); }
          },
        }, "✕ Quitar")));
  }));
}

export async function domainScreen(main, { params, go }) {
  main.replaceChildren(h("h1", "Tu dominio"), loading());
  const apps = await api("GET", "/v1/apps");
  if (!apps.length) {
    main.replaceChildren(h("h1", "Tu dominio"), h("div.card", h("p", "Primero crea una app en ", h("a", { href: "#/apps" }, "Mis apps"), ".")));
    return;
  }
  const app = pickApp(apps, params[0]);
  const area = h("div", loading());
  const listBox = h("div");
  const openWizard = (start) => {
    area.replaceChildren(wizard(app, null, () => { reload(); }, start));
    area.scrollIntoView({ block: "start" });
  };
  const reload = async () => {
    try {
      const data = await api("GET", `${slugOf(app)}/domains`);
      listBox.replaceChildren(domainList(app, data, reload, openWizard));
      area.replaceChildren(h("button.btn", { type: "button", id: "connect-domain", onclick: () => openWizard(null) }, "＋ Conectar un dominio"));
    } catch (e) {
      if (e.status !== 401) listBox.replaceChildren(errorBox(e, "No se han podido cargar los dominios de esta app."));
    }
  };
  main.replaceChildren(
    h("div.row.between", h("h1", "Tu dominio"), appPicker(apps, app, (a) => go(`#/dominio/${encodeURIComponent(a)}`))),
    h("p", "Para que tu web se vea en tu propio dominio (por ejemplo ", h("strong", "mitienda.com"), "). Si lo tenías en DYPAI, es aquí donde lo cambias a tu servidor."),
    listBox, area);
  await reload();
  if (params[1] === "nuevo") openWizard(null);
}
