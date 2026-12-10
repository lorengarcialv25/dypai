import * as React from "react";
import { navigate } from "@/lib/router";

/** <a> that changes screen without reloading the page. */
export const Link = React.forwardRef<HTMLAnchorElement, React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }>(({ href, onClick, ...props }, ref) => (
  <a ref={ref} href={href} {...props}
    onClick={(e) => {
      onClick?.(e);
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0 || props.target) return;
      e.preventDefault();
      navigate(href);
    }} />
));
Link.displayName = "Link";

/** Link to the app's web, in a new tab. */
export function External({ href, children, className }: { href: string; children?: React.ReactNode; className?: string }) {
  return <a href={href} target="_blank" rel="noopener noreferrer" className={className}>{children ?? href}</a>;
}
