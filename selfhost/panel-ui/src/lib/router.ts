// Tiny router: the screens live at real paths (/apps, /dominio/tienda…), the
// server answers index.html for them (api/src/panel/routes.ts). Old links
// with #/… still work.
import { useEffect, useState } from "react";

export const SCREEN_PATHS = ["apps", "conectar", "servicios", "dominio", "datos", "versiones", "mudanza", "ayuda"] as const;
export type ScreenPath = (typeof SCREEN_PATHS)[number];

export interface Route { screen: ScreenPath; params: string[] }

function parse(): Route {
  const raw = location.hash.startsWith("#/") ? location.hash.slice(1) : location.pathname;
  const [first = "", ...rest] = raw.replace(/^\/+/, "").split("/").filter(Boolean);
  const screen = (SCREEN_PATHS as readonly string[]).includes(first) ? (first as ScreenPath) : "apps";
  return { screen, params: rest.map(decodeURIComponent) };
}

export function navigate(to: string, replace = false) {
  if (replace) history.replaceState(null, "", to); else history.pushState(null, "", to);
  window.dispatchEvent(new Event("panel:navigate"));
  window.scrollTo(0, 0);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    if (location.hash.startsWith("#/")) { const r = parse(); navigate(`/${[r.screen, ...r.params.map(encodeURIComponent)].join("/")}`, true); }
    const on = () => setRoute(parse());
    window.addEventListener("popstate", on);
    window.addEventListener("panel:navigate", on);
    return () => { window.removeEventListener("popstate", on); window.removeEventListener("panel:navigate", on); };
  }, []);
  return route;
}

/** Path to a screen, with the app (and more) as extra segments. */
export const to = (screen: ScreenPath, ...params: string[]) => `/${[screen, ...params.map(encodeURIComponent)].join("/")}`;
