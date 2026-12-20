import { contrastIssues, deriveColors, type CustomTheme } from "./customThemes.ts";
import type { ResolvedTheme } from "./theme.ts";
import type { Project } from "./types.ts";

// The theme of each project (flag perProjectTheme). A project uses the app
// theme, a built-in palette, or a custom palette. The choice lives in the
// localStorage of this viewer, as the custom palettes do.
//
// The key is the project folder, not its ID: the projects table has an
// INTEGER PRIMARY KEY, so SQLite gives a removed project's ID to the next
// project. The folder is unique, a rename keeps it, and nothing moves it.

export const PROJECT_THEMES_KEY = "halv.project-themes.v1";

export const APP_THEME = "app";
const BUILT_IN_PALETTES = ["light", "dark"] as const satisfies readonly ResolvedTheme[];

export type ProjectThemeChoice =
  | typeof APP_THEME
  | `builtin:${ResolvedTheme}`
  | `custom:${string}`;

/** Project folder to choice. A project without an entry uses the app theme. */
export type ProjectThemes = Readonly<Record<string, ProjectThemeChoice>>;

/** What identifies a project here: its folder. */
export type ProjectThemeTarget = Pick<Project, "rootPath">;

const MAX_ROOT_PATH = 4096;

function isProjectKey(key: string) {
  // An ID key, from before the folder key, never matches a folder.
  return key.length > 0 && key.length <= MAX_ROOT_PATH && !/^\d+$/.test(key);
}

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
      if (isProjectKey(projectId) && isProjectThemeChoice(choice) && choice !== APP_THEME) {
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

export function projectThemeChoice(
  themes: ProjectThemes,
  project: ProjectThemeTarget,
): ProjectThemeChoice {
  return Object.prototype.hasOwnProperty.call(themes, project.rootPath)
    ? themes[project.rootPath]
    : APP_THEME;
}

/** The app theme removes the entry, so the map holds only overrides. */
export function withProjectTheme(
  themes: ProjectThemes,
  project: ProjectThemeTarget,
  choice: ProjectThemeChoice,
): ProjectThemes {
  const next: Record<string, ProjectThemeChoice> = { ...themes };
  if (choice === APP_THEME) delete next[project.rootPath];
  else next[project.rootPath] = choice;
  return next;
}

/** A custom palette that the contrast checks accept: the only kind that a
 *  project can use, so the picker offers only these. */
export function isUsableProjectPalette(palette: CustomTheme): boolean {
  return contrastIssues(deriveColors(palette)).length === 0;
}

function usablePalette(id: string, customThemes: readonly CustomTheme[]) {
  const palette = customThemes.find((theme) => theme.id === id);
  return palette && isUsableProjectPalette(palette) ? palette : null;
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
  const palette = usablePalette(choice.slice("custom:".length), customThemes);
  return palette ? { appearance: palette.appearance, palette } : null;
}

/** The value that the picker shows. A palette that the project cannot use
 *  (deleted, or failing the contrast checks) shows the app theme, as
 *  resolveProjectTheme applies it. */
export function visibleProjectThemeChoice(
  choice: ProjectThemeChoice,
  customThemes: readonly CustomTheme[],
): ProjectThemeChoice {
  if (!choice.startsWith("custom:")) return choice;
  return usablePalette(choice.slice("custom:".length), customThemes) ? choice : APP_THEME;
}
