import * as React from "react";
import { cn } from "@/lib/utils";

const field =
  "flex w-full rounded-lg border border-input bg-card px-3 text-base text-foreground shadow-[inset_0_1px_1px_rgba(21,21,22,0.04)] transition-colors placeholder:text-muted-foreground/80 focus-visible:border-brand-accent/60 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-brand-accent/20 disabled:cursor-not-allowed disabled:opacity-50 aria-[invalid=true]:border-warning/60";

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(({ className, ...props }, ref) => (
  <input ref={ref} className={cn(field, "h-10", className)} {...props} />
));
Input.displayName = "Input";

/** Native <select> with the Input's look (Radix Select injects a <style> tag, which the CSP forbids). */
export const NativeSelect = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(({ className, ...props }, ref) => (
  <select ref={ref} className={cn(field, "h-10 cursor-pointer appearance-none bg-[length:16px] bg-[right_10px_center] bg-no-repeat pr-9 select-chevron", className)} {...props} />
));
NativeSelect.displayName = "NativeSelect";
