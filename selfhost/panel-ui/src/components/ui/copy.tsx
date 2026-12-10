// Copy to the clipboard: a button, and a code block with the button inside.
import * as React from "react";
import { Check, Copy } from "lucide-react";
import { Button, type ButtonProps } from "./button";
import { toast } from "./toast";
import { cn } from "@/lib/utils";

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.className = "fixed -left-[9999px]";
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  toast("Copiado");
}

export function CopyButton({ text, label = "Copiar", className, variant = "outline", size = "sm", ...rest }: { text: string | (() => string); label?: string } & ButtonProps) {
  const [done, setDone] = React.useState(false);
  return (
    <Button variant={variant} size={size} className={cn("copy", className)} {...rest}
      onClick={async () => { await copyText(typeof text === "function" ? text() : text); setDone(true); setTimeout(() => setDone(false), 1600); }}>
      {done ? <Check aria-hidden /> : <Copy aria-hidden />}
      {done ? "Copiado" : label}
    </Button>
  );
}

/** Dark code block. `shown` may hide a secret; «Copiar» always copies `text`. */
export function CodeBlock({ text, shown, className }: { text: string; shown?: string; className?: string }) {
  return (
    <div className={cn("codebox group relative overflow-hidden rounded-xl bg-code text-code-foreground shadow-crisp", className)}>
      <pre className="code max-h-80 overflow-auto whitespace-pre-wrap break-all px-4 py-3.5 font-mono text-[13px] leading-relaxed sm:pr-28"><code>{shown ?? text}</code></pre>
      <div className="flex justify-end border-t border-white/10 px-2 py-1.5 sm:absolute sm:right-2 sm:top-2 sm:border-0 sm:p-0">
        <CopyButton text={text} variant="soft" size="xs" className="bg-white/10 text-white hover:bg-white/20" />
      </div>
    </div>
  );
}

/** Inline monospace text (a name, an address). */
export const Mono = ({ children, className }: { children: React.ReactNode; className?: string }) => (
  <code className={cn("rounded-md bg-muted px-1.5 py-0.5 font-mono text-[0.9em] text-foreground break-all", className)}>{children}</code>
);

/** A sentence to paste to your Claude: readable text, not code. */
export function Phrase({ text, className }: { text: string; className?: string }) {
  return (
    <div className={cn("phrase flex items-start gap-3 rounded-xl bg-brand-accent/[0.06] px-4 py-3.5 ring-1 ring-inset ring-brand-accent/15", className)}>
      <p className="flex-1 text-base leading-relaxed text-foreground">«{text}»</p>
      <CopyButton text={text} size="xs" />
    </div>
  );
}
