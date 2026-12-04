import type { Config } from "tailwindcss";

export default {
  darkMode: "class",
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    borderRadius: {
      none: "0",
      sm: "var(--radius-4)",
      DEFAULT: "var(--radius-4)",
      md: "var(--radius-6)",
      lg: "var(--radius-8)",
      xl: "var(--radius-12)",
      "2xl": "var(--radius-12)",
      "3xl": "var(--radius-12)",
      full: "var(--radius-pill)",
    },
    extend: {
      fontSize: {
        meta: ["var(--type-meta)", "1.35"],
        label: ["var(--type-label)", "1.35"],
        body: ["var(--type-body)", "1.45"],
        reading: ["var(--type-reading)", "1.5"],
        title: ["var(--type-title)", "1.35"],
        display: ["var(--type-display)", "1.2"],
        hero: ["var(--type-hero)", "1.2"],
        "hero-lg": ["var(--type-hero-lg)", "1.1"],
        "hero-xl": ["var(--type-hero-xl)", "1.1"],
        mark: ["var(--type-mark)", "1"],
        xs: ["var(--type-meta)", "1rem"],
        sm: ["var(--type-label)", "1.25rem"],
        base: ["var(--type-body)", "1.5rem"],
        lg: ["var(--type-reading)", "1.75rem"],
        xl: ["var(--type-title)", "1.75rem"],
        "2xl": ["var(--type-title)", "2rem"],
        "3xl": ["var(--type-display)", "2.25rem"],
        "4xl": ["var(--type-display)", "2.5rem"],
      },
      zIndex: {
        base: "var(--layer-base)",
        "raised-content": "var(--layer-raised-content)",
        "local-actions": "var(--layer-local-actions)",
        "local-menu": "var(--layer-local-menu)",
        panel: "var(--layer-panel)",
        overlay: "var(--layer-overlay)",
        popover: "var(--layer-popover)",
        "secondary-dialog": "var(--layer-secondary-dialog)",
        extensions: "var(--layer-extensions)",
        automations: "var(--layer-automations)",
        environments: "var(--layer-environments)",
        palette: "var(--layer-palette)",
        portal: "var(--layer-portal)",
        confirm: "var(--layer-confirm)",
      },
      colors: {
        surface: {
          base: "rgb(var(--surface-base) / <alpha-value>)",
          panel: "rgb(var(--surface-panel) / <alpha-value>)",
          raised: "rgb(var(--surface-raised) / <alpha-value>)",
          sunken: "rgb(var(--surface-sunken) / <alpha-value>)",
          glass: "rgb(var(--surface-glass) / <alpha-value>)",
          border: "rgb(var(--surface-border) / <alpha-value>)",
        },
        content: {
          primary: "rgb(var(--content-primary) / <alpha-value>)",
          secondary: "rgb(var(--content-secondary) / <alpha-value>)",
          muted: "rgb(var(--content-muted) / <alpha-value>)",
          inverse: "rgb(var(--content-inverse) / <alpha-value>)",
        },
        accent: {
          DEFAULT: "rgb(var(--accent) / <alpha-value>)",
          strong: "rgb(var(--accent-strong) / <alpha-value>)",
          muted: "rgb(var(--accent-muted) / <alpha-value>)",
          contrast: "rgb(var(--accent-contrast) / <alpha-value>)",
        },
        danger: {
          DEFAULT: "rgb(var(--danger) / <alpha-value>)",
          surface: "rgb(var(--danger-surface) / <alpha-value>)",
        },
        warning: {
          DEFAULT: "rgb(var(--warning) / <alpha-value>)",
          surface: "rgb(var(--warning-surface) / <alpha-value>)",
        },
        // Control boundary (inputs, selects, segmented groups): >= 3:1.
        line: {
          strong: "rgb(var(--line-strong) / <alpha-value>)",
        },
        diff: {
          add: "rgb(var(--add) / <alpha-value>)",
          "add-bg": "rgb(var(--add-bg) / <alpha-value>)",
          del: "rgb(var(--del) / <alpha-value>)",
          "del-bg": "rgb(var(--del-bg) / <alpha-value>)",
        },
        preview: {
          canvas: "rgb(var(--preview-canvas) / <alpha-value>)",
        },
        code: {
          bg: "rgb(var(--code-bg) / <alpha-value>)",
          header: "rgb(var(--code-header) / <alpha-value>)",
        },
      },
      fontFamily: {
        sans: [
          "-apple-system",
          "BlinkMacSystemFont",
          "\"SF Pro Text\"",
          "\"Segoe UI\"",
          "system-ui",
          "sans-serif",
        ],
        mono: [
          "ui-monospace",
          "\"SF Mono\"",
          "\"JetBrains Mono\"",
          "Menlo",
          "monospace",
        ],
      },
      // Three weights only (#128 T5).
      fontWeight: {
        bold: "600",
        extrabold: "600",
        black: "600",
      },
    },
  },
  plugins: [],
} satisfies Config;
