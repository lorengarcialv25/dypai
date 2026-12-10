// «Datos»: a read-only look at the tables of one app: the list, the rows
// (50 a page), a text search done by the server and a CSV for Excel.
// Nothing here edits: the server reads as the app's own role, READ ONLY.
import * as React from "react";
import { Binary, Calendar, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Download, FileJson, Hash, Key, Search, Table2, ToggleLeft, Type } from "lucide-react";
import { api } from "@/lib/api";
import type { ScreenProps } from "@/App";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Cell } from "@/components/ui/cell";
import { CopyButton } from "@/components/ui/copy";
import { Dialog, DialogBody, DialogClose, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ErrorAlert } from "@/components/ui/alert";
import { AppScope } from "@/components/layout/app-scope";
import { Loading } from "@/components/layout/page";
import { cn } from "@/lib/utils";

interface TableInfo { name: string; rows: number; exact: boolean }
interface Page {
  table: string; page: number; page_size: number; columns: string[]; types: string[]; primary_key: boolean[];
  rows: (string | null)[][]; has_more: boolean; searchable: boolean; total: number; total_capped: boolean;
}

/** Icon by Postgres type, like the web's column header. */
function typeIcon(t: string) {
  if (t.includes("bool")) return ToggleLeft;
  if (/int|numeric|decimal|real|double|serial/.test(t)) return Hash;
  if (t.includes("date") || t.includes("time")) return Calendar;
  if (t.includes("json")) return FileJson;
  if (t.includes("bytea")) return Binary;
  return Type;
}
const shortType = (t: string) => ({ "character varying": "varchar", "timestamp with time zone": "timestamptz", "timestamp without time zone": "timestamp", "double precision": "float8", boolean: "bool", integer: "int4", bigint: "int8", smallint: "int2" } as Record<string, string>)[t] ?? t;
const num = (n: number) => n.toLocaleString("es-ES");

function Viewer({ view, onClose }: { view: { text: string; kind: "json" | "text" } | null; onClose: () => void }) {
  let shown = view?.text ?? "";
  if (view?.kind === "json") { try { shown = JSON.stringify(JSON.parse(shown), null, 2); } catch { /* show as is */ } }
  return (
    <Dialog open={!!view} onOpenChange={(o) => !o && onClose()} className="max-w-2xl" aria-label="Contenido de la celda">
      <DialogHeader><DialogTitle>{view?.kind === "json" ? "Contenido (JSON)" : "Texto completo"}</DialogTitle></DialogHeader>
      <DialogClose onClick={onClose} />
      <DialogBody className="space-y-3">
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/60 p-3 font-mono text-xs">{shown}</pre>
        <CopyButton text={view?.text ?? ""} />
      </DialogBody>
    </Dialog>
  );
}

const base = (app: string) => `/panel/api/data/${encodeURIComponent(app)}`;
const qs = (o: Record<string, string | number>) => new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v)])).toString();

function Rows({ app, table }: { app: string; table: string }) {
  const [page, setPage] = React.useState(1);
  const [text, setText] = React.useState("");
  const [q, setQ] = React.useState("");
  const [data, setData] = React.useState<Page | null>(null);
  const [error, setError] = React.useState<unknown>(null);

  React.useEffect(() => {
    let live = true;
    setError(null);
    api<Page>("GET", `${base(app)}/rows?${qs({ table, page, q })}`)
      .then((d) => live && setData(d))
      .catch((e) => live && e?.status !== 401 && setError(e));
    return () => { live = false; };
  }, [app, table, page, q]);

  const go = (p: number) => { setData(null); setPage(p); };
  const [view, setView] = React.useState<{ text: string; kind: "json" | "text" } | null>(null);
  const submit = (e: React.FormEvent) => { e.preventDefault(); setData(null); setPage(1); setQ(text.trim()); };
  const csv = `${base(app)}/export?${qs({ table, q })}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-mono">{table}</CardTitle>
        <CardDescription>Solo lectura: desde aquí no se puede cambiar nada.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <form onSubmit={submit} className="flex gap-2 sm:max-w-sm sm:flex-1" role="search">
            <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Buscar en los textos…" aria-label="Buscar en la tabla" disabled={data ? !data.searchable : false} />
            <Button type="submit" variant="outline"><Search aria-hidden />Buscar</Button>
          </form>
          <Button asChild variant="outline"><a href={csv} download><Download aria-hidden />Descargar en Excel (CSV)</a></Button>
        </div>
        {error ? <ErrorAlert error={error} plain="No se han podido leer los datos." /> : !data ? <Loading /> : (
          <>
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full min-w-max text-left text-sm">
                <thead className="bg-muted/60 text-left">
                  <tr>{data.columns.map((c, i) => {
                    const Icon = data.primary_key[i] ? Key : typeIcon(data.types[i]);
                    return (
                      <th key={c} scope="col" className="whitespace-nowrap px-3 py-2 font-medium normal-case tracking-normal">
                        <span className="flex items-center gap-1.5">
                          <Icon className={cn("size-3.5 shrink-0", data.primary_key[i] ? "text-warning" : "text-muted-foreground")} aria-hidden />
                          <span className="text-xs text-foreground/80">{c}</span>
                          <span className="text-micro font-normal text-muted-foreground">{data.primary_key[i] ? "clave · " : ""}{shortType(data.types[i])}</span>
                        </span>
                      </th>
                    );
                  })}</tr>
                </thead>
                <tbody>
                  {data.rows.map((r, i) => (
                    <tr key={i} className="border-t transition-colors hover:bg-muted/40">
                      {r.map((v, j) => (
                        <td key={j} className="max-w-xs truncate px-3 py-2"><Cell value={v} type={data.types[j]} onOpen={(text, kind) => setView({ text, kind })} /></td>
                      ))}
                    </tr>
                  ))}
                  {!data.rows.length ? <tr><td colSpan={Math.max(data.columns.length, 1)} className="px-3 py-8 text-center text-muted-foreground">{q ? "Nada coincide con tu búsqueda." : "Esta tabla está vacía."}</td></tr> : null}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
              <span className="tabular-nums">
                {data.total ? `${num((data.page - 1) * data.page_size + 1)}–${num((data.page - 1) * data.page_size + data.rows.length)} de ${data.total_capped ? "más de " : ""}${num(data.total)} filas` : "0 filas"}
              </span>
              <span className="flex items-center gap-1">
                <Button variant="outline" size="icon-sm" aria-label="Primera página" disabled={page <= 1} onClick={() => go(1)}><ChevronsLeft aria-hidden /></Button>
                <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => go(page - 1)}><ChevronLeft aria-hidden />Anterior</Button>
                <span className="px-2 tabular-nums">Página {data.page}</span>
                <Button variant="outline" size="sm" disabled={!data.has_more} onClick={() => go(page + 1)}>Siguiente<ChevronRight aria-hidden /></Button>
                <Button variant="outline" size="icon-sm" aria-label="Última página" disabled={!data.has_more || data.total_capped} onClick={() => go(Math.max(1, Math.ceil(data.total / data.page_size)))}><ChevronsRight aria-hidden /></Button>
              </span>
            </div>
          </>
        )}
        <Viewer view={view} onClose={() => setView(null)} />
      </CardContent>
    </Card>
  );
}

function Tables({ app }: { app: string }) {
  const [tables, setTables] = React.useState<TableInfo[] | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const [table, setTable] = React.useState<string | null>(null);
  React.useEffect(() => {
    api<{ tables: TableInfo[] }>("GET", `${base(app)}/tables`)
      .then((d) => { setTables(d.tables); setTable(d.tables[0]?.name ?? null); })
      .catch((e) => e?.status !== 401 && setError(e));
  }, [app]);

  if (error) return <ErrorAlert error={error} plain="No se han podido cargar las tablas." />;
  if (!tables) return <Loading />;
  if (!tables.length) return <Card><CardContent className="text-muted-foreground">Esta app todavía no tiene tablas.</CardContent></Card>;
  return (
    <div className="grid gap-4 lg:grid-cols-[14rem_minmax(0,1fr)]">
      <nav aria-label="Tablas" className="flex flex-row gap-1 overflow-x-auto lg:flex-col">
        {tables.map((t) => (
          <button key={t.name} type="button" onClick={() => setTable(t.name)} aria-current={t.name === table ? "true" : undefined}
            className={cn("flex h-10 shrink-0 items-center justify-between gap-3 rounded-lg px-3 text-sm font-medium transition-colors",
              t.name === table ? "bg-brand-accent/10 text-brand-accent-strong" : "text-foreground/80 hover:bg-muted")}>
            <span className="flex min-w-0 items-center gap-2"><Table2 className="size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="truncate">{t.name}</span></span>
            <span className="text-xs text-muted-foreground">{t.exact ? "" : "~"}{t.rows.toLocaleString("es-ES")}</span>
          </button>
        ))}
      </nav>
      {table ? <Rows key={table} app={app} table={table} /> : null}
    </div>
  );
}

export function DatosScreen({ params }: ScreenProps) {
  return (
    <AppScope screen="datos" params={params} title="Datos"
      description="Mira lo que hay guardado en tu app (clientes, pedidos…) y descárgalo en Excel. Solo se puede mirar, no cambiar.">
      {(app) => <Tables app={app} />}
    </AppScope>
  );
}
