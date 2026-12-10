// Light / dark: follows the computer until the person picks one.
const KEY = "dypai-theme";
export type Theme = "light" | "dark";

export function currentTheme(): Theme {
  const saved = localStorage.getItem(KEY);
  if (saved === "light" || saved === "dark") return saved;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
export function applyTheme(t: Theme = currentTheme()) {
  document.documentElement.classList.toggle("dark", t === "dark");
}
export function setTheme(t: Theme) {
  localStorage.setItem(KEY, t);
  applyTheme(t);
}
