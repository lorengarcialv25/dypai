// How one cell of a table looks (adapted from the web's data grid
// CellFormatter, read-only): NULL in grey, booleans with icon AND word,
// readable dates, UUIDs small, JSON folded (opens in a dialog), long text cut.
// The server sends every value as text plus the column's Postgres type.
import { Check, X } from "lucide-react";
import { humanDate } from "@/lib/format";
import { cn } from "@/lib/utils";

const MAX_INLINE = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function Cell({ value, type, onOpen }: { value: string | null; type: string; onOpen: (v: string, kind: "json" | "text") => void }) {
  if (value === null) return <span className="select-none text-xs italic text-muted-foreground/60">NULL</span>;
  const t = type.toLowerCase();

  if (t === "boolean") {
    const yes = value === "true";
    return (
      <span className={cn("inline-flex items-center gap-1 text-xs font-medium", yes ? "text-success" : "text-muted-foreground")}>
        {yes ? <Check className="size-3.5" aria-hidden /> : <X className="size-3.5" aria-hidden />}{yes ? "Sí" : "No"}
      </span>
    );
  }
  if (/^(smallint|integer|bigint|numeric|real|double precision)$/.test(t)) return <span className="tabular-nums">{value}</span>;
  if (t.startsWith("timestamp")) {
    const iso = value.replace(" ", "T");
    return <span className="tabular-nums" title={value}>{Number.isNaN(new Date(iso).getTime()) ? value : humanDate(iso)}</span>;
  }
  if (t === "date") return <span className="tabular-nums">{value}</span>;
  if (t === "uuid" || UUID.test(value)) return <span className="font-mono text-xs text-muted-foreground">{value}</span>;
  if (t.startsWith("json")) {
    return (
      <button type="button" onClick={() => onOpen(value, "json")} title="Ver completo"
        className="flex max-w-full items-center gap-1.5 text-left font-mono text-xs text-muted-foreground transition-colors hover:text-foreground">
        <span className="shrink-0 rounded bg-muted px-1 py-px text-micro">{value.startsWith("[") ? "[ ]" : "{ }"}</span>
        <span className="truncate">{value.length > 40 ? value.slice(0, 40) + "…" : value}</span>
      </button>
    );
  }
  if (value.length > MAX_INLINE || value.includes("\n")) {
    return (
      <button type="button" onClick={() => onOpen(value, "text")} title="Ver completo" className="max-w-full truncate text-left transition-colors hover:text-brand-accent-strong">
        {value.replace(/\n/g, " ").slice(0, MAX_INLINE)}…
      </button>
    );
  }
  return <span>{value}</span>;
}
