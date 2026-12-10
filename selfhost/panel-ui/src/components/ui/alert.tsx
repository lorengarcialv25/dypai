// Alert — a message box with an icon and words (never colour alone).
import * as React from "react";
import { AlertTriangle, CheckCircle2, Info, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

const KINDS = {
  info: { Icon: Info, cls: "bg-muted/70 text-foreground [&>svg]:text-muted-foreground", role: "status" },
  ok: { Icon: CheckCircle2, cls: "bg-success/[0.07] text-foreground ring-1 ring-inset ring-success/20 [&>svg]:text-success", role: "status" },
  warn: { Icon: AlertTriangle, cls: "bg-warning/[0.07] text-foreground ring-1 ring-inset ring-warning/25 [&>svg]:text-warning", role: "status" },
  bad: { Icon: XCircle, cls: "bg-danger/[0.06] text-foreground ring-1 ring-inset ring-danger/25 [&>svg]:text-danger", role: "alert" },
} as const;

export function Alert({ kind = "info", title, children, className, id }: {
  kind?: keyof typeof KINDS; title?: React.ReactNode; children?: React.ReactNode; className?: string; id?: string;
}) {
  const { Icon, cls, role } = KINDS[kind];
  return (
    <div id={id} role={role} className={cn("alert", `alert-${kind}`, "flex gap-3 rounded-lg px-4 py-3 text-sm", cls, className)}>
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className="text-body [&_a]:text-brand-accent [&_a]:underline [&_ul]:list-disc [&_ul]:pl-5">{children}</div> : null}
      </div>
    </div>
  );
}

/** An API error in plain words, with the technical detail folded away. */
export function ErrorAlert({ error, plain }: { error: unknown; plain?: string }) {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return (
    <Alert kind="bad" title={plain || msg}>
      {plain && msg && msg !== plain ? (
        <details className="text-xs"><summary className="cursor-pointer text-muted-foreground">Detalle técnico</summary><code className="break-all">{msg}</code></details>
      ) : null}
    </Alert>
  );
}
