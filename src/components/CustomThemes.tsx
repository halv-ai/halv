import { useState } from "react";
import { copyText } from "../clipboard";
import {
  adjustedCanvas, canAddTheme, contrastIssues, deriveColors, exportTheme, hex, importTheme, NAME_LIMIT, THEME_LIMIT,
  type CustomTheme, type ThemeLibrary,
} from "../customThemes";
import { confirmDialog } from "../dialogs";
import { useT } from "../i18n/runtime";

export interface CustomThemesProps {
  library: ThemeLibrary;
  saveFailed: boolean;
  appearance: CustomTheme["appearance"];
  onChange: (library: ThemeLibrary) => void;
}

const button = "rounded-md border border-surface-border/30 px-2 py-1 hover:bg-surface-raised";
const field = "min-w-0 rounded-md border border-surface-border/40 bg-surface-base px-2 py-1";

export function CustomThemes({ library, saveFailed, appearance, onChange }: CustomThemesProps) {
  const t = useT();
  const { themes, activeId } = library;
  const [draft, setDraft] = useState<CustomTheme | null>(null);
  const [json, setJson] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const valid = draft && hex(draft.canvas) && hex(draft.accent);
  const preview = valid && draft ? deriveColors(draft) : null;
  const adjusted = draft && preview && adjustedCanvas(draft, preview);
  const issues = preview ? contrastIssues(preview) : [];

  function atLimit() {
    if (canAddTheme(themes)) return false;
    setMessage(t("You can save up to {limit} themes. Delete one to add another.", { limit: THEME_LIMIT }));
    return true;
  }

  function edit(theme: CustomTheme | null) {
    if (theme && !themes.some(item => item.id === theme.id) && atLimit()) return;
    setMessage("");
    setJson(null);
    setDraft(theme);
  }

  function save(theme: CustomTheme) {
    const existing = themes.some(item => item.id === theme.id);
    if (!existing && atLimit()) return;
    const next = existing
      ? themes.map(item => item.id === theme.id ? theme : item)
      : [...themes, theme];
    onChange({ themes: next, activeId: theme.id });
    edit(null);
  }

  async function remove(theme: CustomTheme) {
    if (!await confirmDialog({
      danger: true, message: t("Delete theme {name}?", { name: theme.name }),
      confirmLabel: t("Delete"),
    })) return;
    onChange({
      themes: themes.filter(item => item.id !== theme.id),
      activeId: activeId === theme.id ? null : activeId,
    });
    edit(null);
  }

  function paste() {
    try {
      const theme = importTheme(json ?? "");
      edit({ ...theme, id: crypto.randomUUID() });
    } catch {
      setMessage(t("Invalid theme JSON. Check the ID, name, appearance and hex colors."));
    }
  }

  return (
    <div className="space-y-2 text-sm text-content-primary">
      <h4 className="font-medium">{t("Custom themes")}</h4>
      {themes.map(theme => (
        <div key={theme.id} role="group" aria-label={theme.name} className="flex flex-wrap items-center gap-2">
          <button type="button" aria-pressed={activeId === theme.id}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-left"
            onClick={() => onChange({ themes, activeId: theme.id })}>
            <span className="size-5 shrink-0 rounded-full border-4" style={{ background: theme.colors?.["surface-base"] ?? theme.canvas, borderColor: theme.colors?.accent ?? theme.accent }} />
            <span className="truncate">{theme.name}</span>
            {activeId === theme.id && <span aria-hidden="true">✓</span>}
          </button>
          <button type="button" className={button} onClick={() => edit(theme)}>{t("Edit")}</button>
          <button type="button" className={button} onClick={() => edit({
            ...theme, id: crypto.randomUUID(), name: t("Copy of {name}", { name: theme.name }).slice(0, NAME_LIMIT),
          })}>{t("Duplicate")}</button>
          <button type="button" className={button} onClick={async () => {
            setMessage(await copyText(exportTheme(theme)) ? t("Copied") : t("Copy failed"));
          }}>{t("Export JSON")}</button>
          <button type="button" className={button} onClick={() => void remove(theme)}>{t("Delete")}</button>
        </div>
      ))}
      <div className="flex gap-2">
        <button type="button" className={button} onClick={() => edit({
          id: crypto.randomUUID(), name: "", appearance,
          canvas: appearance === "dark" ? "#0f0e0a" : "#f5f3ed",
          accent: appearance === "dark" ? "#dc7257" : "#a8482f",
        })}>{t("New theme")}</button>
        <button type="button" className={button} onClick={() => { if (!atLimit()) { edit(null); setJson(""); } }}>{t("Import JSON")}</button>
      </div>
      {json !== null && (
        <div className="space-y-2">
          <textarea aria-label={t("Theme JSON")} rows={4} value={json} className={field + " w-full font-mono"}
            onChange={event => setJson(event.target.value)} />
          <div className="flex gap-2">
            <button type="button" className={button} onClick={paste}>{t("Import")}</button>
            <button type="button" className={button} onClick={() => edit(null)}>{t("Cancel")}</button>
          </div>
        </div>
      )}
      {draft && (
        <div className="grid grid-cols-2 gap-3 rounded-lg border border-surface-border/30 p-3">
          <label className="grid gap-1">{t("Theme name")}
            <input className={field} maxLength={NAME_LIMIT} value={draft.name}
              onChange={event => setDraft({ ...draft, name: event.target.value })} />
          </label>
          <label className="grid gap-1">{t("Appearance")}
            <select className={field} value={draft.appearance}
              onChange={event => setDraft({ ...draft, appearance: event.target.value === "dark" ? "dark" : "light" })}>
              <option value="light">{t("Light")}</option>
              <option value="dark">{t("Dark")}</option>
            </select>
          </label>
          {(["canvas", "accent"] as const).map(key => {
            const label = key === "canvas" ? t("Canvas") : t("Accent");
            const token = key === "canvas" ? "surface-base" : "accent";
            const current = draft.colors?.[token] ?? draft[key];
            const change = (value: string) => {
              const colors = { ...draft.colors };
              delete colors[token];
              setDraft({ ...draft, [key]: value, colors: Object.keys(colors).length ? colors : undefined });
            };
            return (
              <div key={key} className="space-y-1">
                <label htmlFor={"theme-" + key}>{label}</label>
                <div className="flex items-center gap-2">
                  <input type="color" className="h-8 w-9 shrink-0 cursor-pointer bg-transparent"
                    aria-label={t("Pick {color}", { color: label })} value={hex(current) ?? "#000000"}
                    onChange={event => change(event.target.value)} />
                  <input id={"theme-" + key} className={field + " w-full font-mono"} value={current}
                    aria-invalid={!hex(current)} onChange={event => change(event.target.value)} />
                </div>
              </div>
            );
          })}
          {adjusted && (
            <p className="col-span-2 text-xs text-content-secondary">
              {t("Applied as {color} to keep text readable.", { color: adjusted })}
            </p>
          )}
          {preview ? (
            <div className="col-span-2 flex items-center justify-between rounded-md px-3 py-2"
              style={{ background: preview["surface-base"], color: preview["content-primary"] }}>
              {t("Preview")}
              <span className="rounded px-2 py-1" style={{ background: preview.accent, color: preview["accent-contrast"] }}>{t("Accent")}</span>
            </div>
          ) : <p className="col-span-2">{t("Use #RGB or #RRGGBB.")}</p>}
          {issues.length > 0 && (
            <div role="alert" className="col-span-2 rounded-md border border-warning/40 bg-warning-surface px-3 py-2 text-content-primary">
              <p>{t("Some colors are below the WCAG AA contrast:")}</p>
              <ul className="mt-1 list-disc pl-5 font-mono text-xs">
                {issues.map(issue => (
                  <li key={issue.color + issue.background}>
                    {t("{color} on {background}: {ratio}:1, needs {minimum}:1", {
                      color: issue.color, background: issue.background,
                      ratio: issue.ratio.toFixed(2), minimum: issue.minimum,
                    })}
                  </li>
                ))}
              </ul>
              <p className="mt-1">{t("Save stays off until every pair passes.")}</p>
            </div>
          )}
          <div className="col-span-2 flex gap-2">
            <button type="button" disabled={!preview || !draft.name.trim() || issues.length > 0}
              className="rounded-md bg-accent px-3 py-1 text-accent-contrast disabled:opacity-50"
              onClick={() => save({ ...draft, name: draft.name.trim() })}>{t("Save")}</button>
            <button type="button" className={button} onClick={() => edit(null)}>{t("Cancel")}</button>
          </div>
        </div>
      )}
      {saveFailed && <p role="status">{t("The palette could not be saved and will be lost on restart.")}</p>}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
