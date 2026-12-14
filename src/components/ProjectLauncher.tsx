import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useT } from "../i18n/runtime";
import { launcherFocusIndex } from "../workspaceLauncher";
import { AgentGlyph } from "./AgentGlyph";

// "New task" without a project (#855). The launcher of a workspace needs a
// project, so this step asks for it first, in the same visual language as
// the workspace launcher. A project row opens the launcher of that project.
// "Text conversation" stays the way to a chat without a project.

export type ProjectLauncherProject = {
  id: number;
  name: string;
  rootPath: string;
  avatar: { initial: string; color: string };
};

type ProjectLauncherProps = {
  projects: ProjectLauncherProject[];
  onProject: (projectId: number) => void;
  onNewProject: () => void;
  onText: () => void;
  /** A change moves the focus to the first row (a New task). */
  focusSignal: number;
};

export function ProjectLauncher({
  projects,
  onProject,
  onNewProject,
  onText,
  focusSignal,
}: ProjectLauncherProps) {
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);
  const lastSignalRef = useRef(focusSignal);

  useEffect(() => {
    if (focusSignal === lastSignalRef.current) return;
    lastSignalRef.current = focusSignal;
    listRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [focusSignal]);

  function onListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = launcherFocusIndex(event.key, index, buttons.length);
    if (next === null) return;
    event.preventDefault();
    buttons[next]?.focus();
  }

  return (
    <div className="workspace-launcher" data-project-launcher data-workspace-launcher>
      <div className="workspace-launcher-column">
        <div className="workspace-launcher-place">
          <h2 className="workspace-launcher-workspace">
            <span className="truncate">{t("New task")}</span>
          </h2>
          <p className="workspace-launcher-hint">
            {t("Choose the project for this task. Its launcher opens next.")}
          </p>
        </div>
        <div
          aria-label={t("Choose a project")}
          className="workspace-launcher-list"
          onKeyDown={onListKeyDown}
          ref={listRef}
          role="group"
        >
          {projects.map((project) => (
            <button
              className="workspace-launcher-item"
              data-launcher-item={`project:${project.id}`}
              key={project.id}
              onClick={() => onProject(project.id)}
              title={project.rootPath}
              type="button"
            >
              <span
                aria-hidden
                className="workspace-launcher-icon project-launcher-avatar"
                data-color={project.avatar.color}
              >
                {project.avatar.initial}
              </span>
              <span className="workspace-launcher-text">
                <span className="workspace-launcher-label">{project.name}</span>
                <span className="workspace-launcher-detail">{project.rootPath}</span>
              </span>
            </button>
          ))}
          <button
            className="workspace-launcher-item"
            data-launcher-item="new-project"
            onClick={onNewProject}
            type="button"
          >
            <span aria-hidden className="workspace-launcher-icon">
              +
            </span>
            <span className="workspace-launcher-text">
              <span className="workspace-launcher-label">{t("New project")}</span>
              <span className="workspace-launcher-detail">{t("Choose a project folder")}</span>
            </span>
          </button>
          <button
            className="workspace-launcher-item"
            data-launcher-item="text"
            onClick={onText}
            type="button"
          >
            <span aria-hidden className="workspace-launcher-icon">
              <AgentGlyph kind="chat" size={15} />
            </span>
            <span className="workspace-launcher-text">
              <span className="workspace-launcher-label">{t("Text conversation")}</span>
              <span className="workspace-launcher-detail">
                {t("A chat without a project")}
              </span>
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
