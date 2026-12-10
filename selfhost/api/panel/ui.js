// Small helpers shared by the panel screens. No framework, no build step.
// Text always goes in with textContent (h()), never as HTML.

let csrf = null;
let onUnauthorized = () => {};
export const setCsrf = (v) => { csrf = v; };
export const setOnUnauthorized = (fn) => { onUnauthorized = fn; };

export class ApiError extends Error {
  constructor(message, status, data) { super(message); this.status = status; this.data = data; }
}

/** fetch against the admin API with the session cookie and, for writes, the CSRF token. */
export async function api(method, path, body) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && csrf) headers["x-csrf-token"] = csrf;
  let res;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin" });
  } catch {
    throw new ApiError("No hay conexión con tu servidor. Comprueba tu internet y vuelve a intentarlo.", 0, null);
  }
  let data = null;
  try { data = await res.json(); } catch {}
  if (res.status === 401 && path !== "/panel/api/login") {
    onUnauthorized();
    throw new ApiError("Tu sesión ha terminado. Vuelve a entrar.", 401, data);
  }
  if (!res.ok) throw new ApiError((data && data.error) || `Error ${res.status}`, res.status, data);
  return data;
}

/** h("div.card", {onclick}, "text", child, [children]) */
export function h(tag, attrs, ...children) {
  const [name, ...classes] = tag.split(".");
  const el = document.createElement(name || "div");
  if (classes.length) el.className = classes.join(" ");
  if (attrs && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className += ` ${v}`;
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  const add = (c) => {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  children.forEach(add);
  return el;
}

/** Status with icon + text: colour is never the only signal. */
export function badge(kind, text) {
  const icon = { ok: "✓", bad: "✕", warn: "!", busy: "◐", todo: "○", info: "i" }[kind] || "•";
  return h(`span.badge.badge-${kind}`, h("span.badge-icon", { "aria-hidden": "true" }, icon), text);
}

export function humanBytes(n) {
  if (n === null || n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(1).replace(".", ",")} ${u[i]}`;
}

export function humanDate(v) {
  if (!v) return "—";
  const d = new Date(v);
  return d.toLocaleString("es-ES", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

let toastTimer = null;
export function toast(text, kind = "ok") {
  let box = document.getElementById("toast");
  if (!box) { box = h("div"); box.id = "toast"; box.setAttribute("role", "status"); document.body.append(box); }
  box.replaceChildren(badge(kind, text));
  box.className = "toast show";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.className = "toast"; }, 4500);
}

/** A modal yes/no. Resolves true when the person confirms. */
export function confirmDialog({ title, text, yes = "Sí, continuar", no = "Cancelar", danger = false }) {
  return new Promise((resolve) => {
    const dlg = h("dialog.dialog");
    const close = (v) => { dlg.close(); dlg.remove(); resolve(v); };
    dlg.append(
      h("h2", title),
      ...(Array.isArray(text) ? text : [text]).map((t) => h("p", t)),
      h("div.row.right",
        h("button.btn.secondary", { type: "button", onclick: () => close(false) }, no),
        h(`button.btn${danger ? ".danger" : ""}`, { type: "button", onclick: () => close(true) }, yes)),
    );
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(false); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h("textarea.offscreen");
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  toast("Copiado");
}

export function copyButton(getText, label = "Copiar") {
  return h("button.btn.small.secondary", { type: "button", onclick: () => copyText(typeof getText === "function" ? getText() : getText) }, "⧉ ", label);
}

/** Error box with a plain message (and the technical detail folded away). */
export function errorBox(err, plain) {
  const msg = plain || (err && err.message) || String(err);
  const detail = plain && err && err.message && err.message !== plain ? err.message : null;
  return h("div.alert.alert-bad", { role: "alert" }, badge("bad", msg),
    detail ? h("details", h("summary", "Detalle técnico"), h("code", detail)) : null);
}

export function loading(text = "Cargando…") {
  return h("p.muted", badge("busy", text));
}

/** <select> of the apps, remembering the last one chosen. */
export function appPicker(apps, current, onchange) {
  const sel = h("select", { id: "app-picker", onchange: (e) => { localStorage.setItem("dypai-app", e.target.value); onchange(e.target.value); } },
    apps.map((a) => h("option", { value: a.app, selected: a.app === current }, a.app)));
  return h("label.field.inline", h("span", "App"), sel);
}

export function pickApp(apps, wanted) {
  const names = apps.map((a) => a.app);
  if (wanted && names.includes(wanted)) return wanted;
  const last = localStorage.getItem("dypai-app");
  return last && names.includes(last) ? last : names[0];
}

/** Code block with a copy button; `display` may hide the secret part. */
export function codeBlock(getReal, getDisplay) {
  const pre = h("pre.code", h("code", getDisplay ? getDisplay() : getReal()));
  return { el: h("div.codebox", pre, h("div.codebox-actions", copyButton(getReal))), refresh: () => pre.firstChild.replaceChildren(getDisplay ? getDisplay() : getReal()) };
}
