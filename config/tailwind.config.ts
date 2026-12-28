import type { Config } from "tailwindcss"
import path from "path"
import tailwindcssAnimate from "tailwindcss-animate"

const src = path.join(process.cwd(), "src")

// src/lib/ui/status-colors.ts builds these names from a template string, so the
// scanner never sees them. Keep the list in step with that file.
const statusClasses = ["success", "warning", "error", "aborted", "neutral", "info"].flatMap((kind) => [
  `text-status-${kind}`,
  `bg-status-${kind}/10`,
  `bg-status-${kind}/20`,
  `border-status-${kind}/30`,
])

const config: Config = {
  darkMode: ["class"],
  content: [
    path.join(src, "pages/**/*.{js,ts,jsx,tsx,mdx}"),
    path.join(src, "components/**/*.{js,ts,jsx,tsx,mdx}"),
    path.join(src, "app/**/*.{js,ts,jsx,tsx,mdx}"),
    path.join(src, "hooks/**/*.{ts,tsx}"),
    path.join(src, "lib/**/*.{ts,tsx}"),
    `!${path.join(src, "**/*.test.{ts,tsx}")}`,
  ],
  safelist: statusClasses,
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: {
        "2xl": "1400px",
      },
    },
    extend: {
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        status: {
          success: "hsl(var(--status-success))",
          warning: "hsl(var(--status-warning))",
          error: "hsl(var(--status-error))",
          aborted: "hsl(var(--status-aborted))",
          neutral: "hsl(var(--status-neutral))",
          info: "hsl(var(--status-info))",
        },
        sidebar: {
          DEFAULT: "hsl(var(--sidebar-background))",
          foreground: "hsl(var(--sidebar-foreground))",
          primary: "hsl(var(--sidebar-primary))",
          "primary-foreground": "hsl(var(--sidebar-primary-foreground))",
          accent: "hsl(var(--sidebar-accent))",
          "accent-foreground": "hsl(var(--sidebar-accent-foreground))",
          border: "hsl(var(--sidebar-border))",
          ring: "hsl(var(--sidebar-ring))",
        },
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      // Default xs (0.75rem) is 9.75px at the 13px root. Keep small labels near 10px.
      fontSize: {
        xs: ["0.8rem", { lineHeight: "1.1rem" }],
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        "pulse-slow": {
          "0%, 100%": { opacity: "1" },
          "50%": { opacity: "0.5" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "pulse-slow": "pulse-slow 2s cubic-bezier(0.4, 0, 0.6, 1) infinite",
      },
    },
  },
  plugins: [tailwindcssAnimate],
}
export default config
