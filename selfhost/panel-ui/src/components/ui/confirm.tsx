// confirm({ title, text, yes, danger }) → Promise<boolean>: a yes/no dialog.
// Mount <ConfirmHost /> once (App.tsx).
import * as React from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "./button";
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "./dialog";

interface Ask { title: string; text: string | string[]; yes?: string; no?: string; danger?: boolean; resolve: (v: boolean) => void }
let show: (a: Ask | null) => void = () => {};

export function confirm(opts: Omit<Ask, "resolve">): Promise<boolean> {
  return new Promise((resolve) => show({ ...opts, resolve }));
}

export function ConfirmHost() {
  const [ask, setAsk] = React.useState<Ask | null>(null);
  React.useEffect(() => { show = setAsk; return () => { show = () => {}; }; }, []);
  const close = (v: boolean) => { ask?.resolve(v); setAsk(null); };
  return (
    <Dialog open={!!ask} onOpenChange={(o) => { if (!o) close(false); }} aria-labelledby="confirm-title" className="max-w-md">
      {ask ? (
        <>
          <DialogHeader className="flex-row items-start gap-3">
            {ask.danger ? <span className="grid size-9 shrink-0 place-items-center rounded-full bg-danger/10 text-danger"><AlertTriangle className="size-4" aria-hidden /></span> : null}
            <DialogTitle id="confirm-title" className="pt-1 text-lg">{ask.title}</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-2 pt-3 text-base text-body">
            {(Array.isArray(ask.text) ? ask.text : [ask.text]).map((t) => <p key={t}>{t}</p>)}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => close(false)}>{ask.no || "Cancelar"}</Button>
            <Button variant={ask.danger ? "destructive" : "brand"} onClick={() => close(true)} autoFocus>{ask.yes || "Sí, continuar"}</Button>
          </DialogFooter>
        </>
      ) : null}
    </Dialog>
  );
}
