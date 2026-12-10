export function humanBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(1).replace(".", ",")} ${u[i]}`;
}

export function humanDate(v: string | null | undefined): string {
  if (!v) return "—";
  return new Date(v).toLocaleString("es-ES", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** «hace 5 minutos», «ayer», or the date. */
export function relativeDate(v: string | null | undefined): string {
  if (!v) return "—";
  const s = (Date.now() - new Date(v).getTime()) / 1000;
  if (s < 60) return "hace un momento";
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  if (s < 172800) return "ayer";
  return new Date(v).toLocaleDateString("es-ES", { day: "numeric", month: "short", year: "numeric" });
}

/** «Peluquería Ana» → «peluqueria-ana» (what an app name can be). */
export function toSlug(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").replace(/-{2,}/g, "-").slice(0, 32);
}
