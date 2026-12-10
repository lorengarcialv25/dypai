// The panel's theme. Same tokens as the DYPAI web (platform/web:
// tailwind.config.ts + globals.css): the colours live as CSS variables in
// src/styles/globals.css; here they only get their Tailwind names.
// To re-skin the panel, edit the variables there, not this file.
import type { Config } from "tailwindcss";
import animate from "tailwindcss-animate";

const hsl = (v: string) => `hsl(var(--${v}) / <alpha-value>)`;

export default {
  darkMode: ["class"],
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"DM Sans Variable"', "system-ui", "-apple-system", "Segoe UI", "sans-serif"],
        mono: ["ui-monospace", "SFMono-Regular", "Menlo", "Monaco", "Consolas", "monospace"],
      },
      colors: {
        border: hsl("border"),
        input: hsl("input"),
        ring: hsl("ring"),
        background: hsl("background"),
        foreground: hsl("foreground"),
        primary: { DEFAULT: hsl("primary"), foreground: hsl("primary-foreground") },
        secondary: { DEFAULT: hsl("secondary"), foreground: hsl("secondary-foreground") },
        destructive: { DEFAULT: hsl("destructive"), foreground: hsl("destructive-foreground") },
        muted: { DEFAULT: hsl("muted"), foreground: hsl("muted-foreground") },
        accent: { DEFAULT: hsl("accent"), foreground: hsl("accent-foreground") },
        popover: { DEFAULT: hsl("popover"), foreground: hsl("popover-foreground") },
        card: { DEFAULT: hsl("card"), foreground: hsl("card-foreground") },
        body: hsl("body"),
        sidebar: {
          DEFAULT: hsl("sidebar-background"),
          foreground: hsl("sidebar-foreground"),
          accent: hsl("sidebar-accent"),
          border: hsl("sidebar-border"),
        },
        "brand-accent": { DEFAULT: hsl("brand-accent"), strong: hsl("brand-accent-strong") },
        "btn-brand": { DEFAULT: hsl("btn-brand"), hover: hsl("btn-brand-hover"), ink: hsl("btn-brand-ink") },
        success: hsl("success"),
        warning: hsl("warning"),
        danger: hsl("danger"),
        code: { DEFAULT: hsl("code-bg"), foreground: hsl("code-fg") },
      },
      // DM Sans is variable: medium/semibold are 450/500 as on the DYPAI web.
      // The hierarchy comes from the size, not from shouting with weight.
      fontWeight: { normal: "400", medium: "450", semibold: "500", bold: "700" },
      fontSize: {
        micro: ["11px", { lineHeight: "1.45" }],
        xs: ["12px", { lineHeight: "1.5" }],
        sm: ["13px", { lineHeight: "1.5" }],
        base: ["14px", { lineHeight: "1.55" }],
        lg: ["16px", { lineHeight: "1.5" }],
        xl: ["20px", { lineHeight: "1.35" }],
        "2xl": ["24px", { lineHeight: "1.3" }],
        "3xl": ["30px", { lineHeight: "1.2" }],
      },
      borderRadius: {
        DEFAULT: "calc(var(--radius) - 6px)", //  4px
        sm: "calc(var(--radius) - 4px)", //  6px
        md: "calc(var(--radius) - 2px)", //  8px
        lg: "var(--radius)", // 10px
        xl: "calc(var(--radius) + 2px)", // 12px
        "2xl": "calc(var(--radius) + 6px)", // 16px
      },
      boxShadow: {
        crisp: "var(--shadow-crisp)",
        "crisp-accent": "var(--shadow-crisp-accent)",
        "crisp-card": "var(--shadow-crisp-card)",
        "crisp-raised": "var(--shadow-crisp-raised)",
        lifted: "var(--shadow-lifted)",
      },
      keyframes: {
        "dialog-in": {
          from: { opacity: "0", transform: "translateY(8px) scale(0.98)" },
          to: { opacity: "1", transform: "translateY(0) scale(1)" },
        },
        "sheet-in": { from: { transform: "translateX(-100%)" }, to: { transform: "translateX(0)" } },
        "fade-up": { from: { opacity: "0", transform: "translateY(4px)" }, to: { opacity: "1", transform: "none" } },
      },
      animation: {
        "dialog-in": "dialog-in 0.22s cubic-bezier(0.32, 0.72, 0, 1)",
        "sheet-in": "sheet-in 0.24s cubic-bezier(0.32, 0.72, 0, 1)",
        "fade-up": "fade-up 0.2s ease-out",
      },
    },
  },
  plugins: [animate],
} satisfies Config;
