// Steps: a numbered list of instructions (Step) and a progress line of
// stages (Stepper). Each stage says its state in words + icon, not colour.
import * as React from "react";
import { Check, Loader2, X } from "lucide-react";
import { cn } from "@/lib/utils";

/** «1 · Haz esto», «2 · Luego esto»… */
export function Steps({ children, className }: { children: React.ReactNode; className?: string }) {
  return <ol className={cn("steps space-y-5 [counter-reset:step]", className)}>{children}</ol>;
}
export function Step({ title, children }: { title?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <li className="relative pl-10 [counter-increment:step] before:absolute before:left-0 before:top-0 before:grid before:size-7 before:place-items-center before:rounded-full before:bg-muted before:text-xs before:font-semibold before:text-foreground before:content-[counter(step)]">
      {title ? <p className="pt-1 font-semibold text-foreground">{title}</p> : null}
      <div className={cn("space-y-2.5 text-body", title ? "mt-1" : "pt-1")}>{children}</div>
    </li>
  );
}

export type StageState = "done" | "current" | "running" | "failed" | "todo";
const WORD: Record<StageState, string> = { done: "Hecho", current: "Ahora", running: "En curso", failed: "Ha fallado", todo: "Pendiente" };

/** Horizontal (wizard) or vertical (progress) list of stages. */
export function Stepper({ stages, orientation = "horizontal", className, label = "Pasos" }: {
  stages: { label: React.ReactNode; state: StageState; detail?: React.ReactNode }[]; orientation?: "horizontal" | "vertical"; className?: string; label?: string;
}) {
  const vertical = orientation === "vertical";
  return (
    <ol aria-label={label} className={cn(vertical ? "progress space-y-0" : "stepper flex flex-wrap items-center gap-x-2 gap-y-2", className)}>
      {stages.map((s, i) => {
        const dot = (
          <span aria-hidden className={cn(
            "step-n grid size-7 shrink-0 place-items-center rounded-full text-xs font-semibold transition-colors",
            s.state === "done" && "bg-success/10 text-success ring-1 ring-inset ring-success/30",
            (s.state === "current" || s.state === "running") && "bg-btn-brand text-btn-brand-ink",
            s.state === "failed" && "bg-danger/10 text-danger ring-1 ring-inset ring-danger/30",
            s.state === "todo" && "bg-card text-muted-foreground ring-1 ring-inset ring-border [border-style:dashed]",
          )}>
            {s.state === "done" ? <Check className="size-4" /> : s.state === "running" ? <Loader2 className="size-4 animate-spin" /> : s.state === "failed" ? <X className="size-4" /> : i + 1}
          </span>
        );
        if (vertical) {
          return (
            <li key={i} className={cn("relative flex gap-3 pb-5 last:pb-0", s.state)}>
              {i < stages.length - 1 ? <span aria-hidden className={cn("absolute left-[13px] top-8 h-[calc(100%-2rem)] w-px", s.state === "done" ? "bg-success/40" : "bg-border")} /> : null}
              {dot}
              <div className="min-w-0 pt-1">
                <p className={cn("text-base", s.state === "todo" ? "text-muted-foreground" : "font-medium text-foreground")}>
                  {s.label} <span className="sr-only">({WORD[s.state]})</span>
                </p>
                {s.detail ? <div className="mt-0.5 text-sm text-muted-foreground">{s.detail}</div> : null}
              </div>
            </li>
          );
        }
        return (
          <li key={i} aria-current={s.state === "current" ? "step" : undefined} className={cn("flex items-center gap-2", s.state)}>
            {dot}
            <span className={cn("text-sm", s.state === "current" ? "font-semibold text-foreground" : "text-muted-foreground")}>
              {s.label}<span className="sr-only"> ({WORD[s.state]})</span>
            </span>
            {i < stages.length - 1 ? <span aria-hidden className="mx-1 hidden h-px w-6 bg-border sm:block" /> : null}
          </li>
        );
      })}
    </ol>
  );
}
