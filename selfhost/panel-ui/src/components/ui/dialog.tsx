// Dialog — same API shape as shadcn/ui's, built on the native <dialog>:
// focus trap, Esc and the backdrop come from the browser. (Radix Dialog
// injects a <style> tag to lock the scroll, which the panel's CSP refuses.)
import * as React from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
  className?: string;
  /** "dialog" = centred box; "sheet" = panel from the left (mobile menu). */
  variant?: "dialog" | "sheet";
  /** false while something is running that must not be interrupted. */
  dismissable?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}

export function Dialog({ open, onOpenChange, children, className, variant = "dialog", dismissable = true, ...aria }: DialogProps) {
  const ref = React.useRef<HTMLDialogElement>(null);
  React.useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  if (!open) return null;
  return (
    <dialog
      ref={ref}
      {...aria}
      className={cn(
        variant === "dialog"
          ? "dialog m-auto w-[calc(100%-2rem)] max-w-lg animate-dialog-in rounded-2xl bg-card p-0 text-card-foreground shadow-lifted"
          : "sheet m-0 h-full max-h-none w-72 max-w-[85vw] animate-sheet-in bg-sidebar p-0 text-sidebar-foreground shadow-crisp-raised",
        className,
      )}
      onCancel={(e) => { e.preventDefault(); if (dismissable) onOpenChange(false); }}
      onClick={(e) => { if (dismissable && e.target === e.currentTarget) onOpenChange(false); }}
    >
      {children}
    </dialog>
  );
}

export function DialogClose({ onClick, label = "Cerrar" }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" onClick={onClick} aria-label={label}
      className="absolute right-4 top-4 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
      <X className="size-4" aria-hidden />
    </button>
  );
}

export const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-col gap-1.5 px-6 pt-6", className)} {...props} />
);
export const DialogTitle = ({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) => (
  <h2 className={cn("text-xl font-semibold tracking-tight", className)} {...props} />
);
export const DialogDescription = ({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) => (
  <p className={cn("text-base text-muted-foreground", className)} {...props} />
);
export const DialogBody = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("px-6 py-5", className)} {...props} />
);
export const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div className={cn("flex flex-col-reverse gap-2 border-t bg-muted/40 px-6 py-4 sm:flex-row sm:justify-end", className)} {...props} />
);
