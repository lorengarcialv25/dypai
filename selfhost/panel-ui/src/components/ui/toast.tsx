// Toasts: «Copiado», «App creada»… Small own store instead of Sonner, which
// injects a <style> tag (forbidden by the CSP).
import * as React from "react";
import { StatusBadge, type Status } from "./badge";

interface Item { id: number; text: string; kind: Status }
let items: Item[] = [];
let next = 1;
const listeners = new Set<(v: Item[]) => void>();
const emit = () => listeners.forEach((l) => l(items));

export function toast(text: string, kind: Status = "ok") {
  const id = next++;
  items = [...items.slice(-2), { id, text, kind }];
  emit();
  setTimeout(() => { items = items.filter((i) => i.id !== id); emit(); }, 4500);
}

export function Toaster() {
  const [list, setList] = React.useState(items);
  React.useEffect(() => { listeners.add(setList); return () => { listeners.delete(setList); }; }, []);
  return (
    <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4">
      {list.map((t) => (
        <div key={t.id} id="toast" className="toast pointer-events-auto flex max-w-md animate-fade-up items-center gap-2 rounded-xl bg-card px-3 py-2.5 text-sm shadow-crisp-raised">
          <StatusBadge kind={t.kind}>{t.kind === "ok" ? "Hecho" : t.kind === "bad" ? "Error" : "Aviso"}</StatusBadge>
          <span>{t.text}</span>
        </div>
      ))}
    </div>
  );
}
