import { contrastIssues, deriveColors, type CustomTheme } from "./customThemes.ts";
import type { ResolvedTheme } from "./theme.ts";

// The theme of each project (flag perProjectTheme). A project uses the app
// theme, a built-in palette, or a custom palette. The choice lives in the
// localStorage of this viewer, as the custom palettes do.

export const PROJECT_THEMES_KEY = "halv.project-themes.v1";

export const APP_THEME = "app";
const BUILT_IN_PALETTES = ["light", "dark"] as const satisfies readonly ResolvedTheme[];

export type ProjectThemeChoice =
  | typeof APP_THEME
  | `builtin:${ResolvedTheme}`
  | `custom:${string}`;

/** Project ID to choice. A project without an entry uses the app theme. */
export type ProjectThemes = Readonly<Record<string, ProjectThemeChoice>>;

/** The theme that replaces the app theme while the project is current. */
export interface ProjectThemeOverride {
  appearance: ResolvedTheme;
  /** Undefined for a built-in palette. */
  palette?: CustomTheme;
}

export function isProjectThemeChoice(value: unknown): value is ProjectThemeChoice {
  if (typeof value !== "string") return false;
  if (value === APP_THEME) return true;
  if (value.startsWith("builtin:")) {
    return (BUILT_IN_PALETTES as readonly string[]).includes(value.slice("builtin:".length));
  }
  // The same ID rule as a custom palette.
  return /^custom:[a-z0-9_-]{1,80}$/i.test(value);
}

export function customThemeChoice(id: string): ProjectThemeChoice {
  return `custom:${id}`;
}

export function readProjectThemes(storage?: Pick<Storage, "getItem"> | null): ProjectThemes {
  try {
    const data: unknown = JSON.parse(
      (storage === undefined ? window.localStorage : storage)?.getItem(PROJECT_THEMES_KEY) ?? "null",
    );
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    const themes: Record<string, ProjectThemeChoice> = {};
    for (const [projectId, choice] of Object.entries(data)) {
      if (/^\d+$/.test(projectId) && isProjectThemeChoice(choice) && choice !== APP_THEME) {
        themes[projectId] = choice;
      }
    }
    return themes;
  } catch {
    return {};
  }
}

/** Returns false when the storage refused the write. */
export function writeProjectThemes(
  themes: ProjectThemes,
  storage?: Pick<Storage, "setItem"> | null,
): boolean {
  try {
    const target = storage === undefined ? window.localStorage : storage;
    if (!target) return false;
    target.setItem(PROJECT_THEMES_KEY, JSON.stringify(themes));
    return true;
  } catch {
    return false;
  }
}

export function projectThemeChoice(themes: ProjectThemes, projectId: number): ProjectThemeChoice {
  return themes[String(projectId)] ?? APP_THEME;
}

/** The app theme removes the entry, so the map holds only overrides. */
export function withProjectTheme(
  themes: ProjectThemes,
  projectId: number,
  choice: ProjectThemeChoice,
): ProjectThemes {
  const next: Record<string, ProjectThemeChoice> = { ...themes };
  if (choice === APP_THEME) delete next[String(projectId)];
  else next[String(projectId)] = choice;
  return next;
}

/**
 * The palette of a choice, or null for the app theme. A custom palette that
 * is deleted, or that fails the contrast checks, also gives null. The entry
 * stays: the palette applies again if the custom themes come back.
 */
export function resolveProjectTheme(
  choice: ProjectThemeChoice | undefined,
  customThemes: readonly CustomTheme[],
): ProjectThemeOverride | null {
  if (!choice || choice === APP_THEME) return null;
  if (choice.startsWith("builtin:")) {
    const appearance = choice.slice("builtin:".length);
    return appearance === "light" || appearance === "dark" ? { appearance } : null;
  }
  const id = choice.slice("custom:".length);
  const palette = customThemes.find((theme) => theme.id === id);
  if (!palette || contrastIssues(deriveColors(palette)).length > 0) return null;
  return { appearance: palette.appearance, palette };
}

/** The value that the picker shows: a missing palette shows the app theme. */
export function visibleProjectThemeChoice(
  choice: ProjectThemeChoice,
  customThemes: readonly CustomTheme[],
): ProjectThemeChoice {
  if (!choice.startsWith("custom:")) return choice;
  const id = choice.slice("custom:".length);
  return customThemes.some((theme) => theme.id === id) ? choice : APP_THEME;
}
