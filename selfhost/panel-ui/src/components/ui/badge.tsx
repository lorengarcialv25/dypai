// Badge — round, with a 10 % tint. Status badges ALWAYS carry an icon and a
// word: colour is never the only signal (people with colour blindness).
import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { CheckCircle2, XCircle, AlertTriangle, Loader2, Circle, Info } from "lucide-react";
import { cn } from "@/lib/utils";

export const badgeVariants = cva(
  "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium [&_svg]:size-3.5 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        neutral: "border-transparent bg-muted text-muted-foreground",
        brand: "border-brand-accent/20 bg-brand-accent/10 text-brand-accent-strong",
        ok: "border-success/20 bg-success/10 text-success",
        warn: "border-warning/25 bg-warning/10 text-warning",
        bad: "border-danger/25 bg-danger/10 text-danger",
      },
    },
    defaultVariants: { variant: "neutral" },
  },
);

export function Badge({ className, variant, ...props }: React.HTMLAttributes<HTMLSpanElement> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export type Status = "ok" | "bad" | "warn" | "busy" | "todo" | "info";
const STATUS = {
  ok: { variant: "ok", Icon: CheckCircle2 },
  bad: { variant: "bad", Icon: XCircle },
  warn: { variant: "warn", Icon: AlertTriangle },
  busy: { variant: "brand", Icon: Loader2 },
  todo: { variant: "neutral", Icon: Circle },
  info: { variant: "neutral", Icon: Info },
} as const;

/** «✓ Funciona», «✕ No responde»…: icon + text, never colour alone. */
export function StatusBadge({ kind, children, className }: { kind: Status; children: React.ReactNode; className?: string }) {
  const { variant, Icon } = STATUS[kind];
  return (
    <Badge variant={variant} className={cn("badge", `badge-${kind}`, className)}>
      <Icon aria-hidden className={kind === "busy" ? "animate-spin" : undefined} />
      {children}
    </Badge>
  );
}
