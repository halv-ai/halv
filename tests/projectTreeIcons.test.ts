import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import { buildProjectTree } from "../src/projectTree.ts";
import type { ProjectTreeState } from "../src/projectTreeState.ts";
import type { Project } from "../src/types.ts";

// A sidebar redesign (#156) removed the icons beside the project names by
// accident, and #192 restored them. The visual suite covers the icons, but
// CI does not run it. This test does run there.

type TreeModule = typeof import("../src/components/ProjectTree.tsx");

let server: ViteDevServer;
let component: TreeModule;

before(async () => {
  // Node strips types but does not compile JSX. Vite loads the component
  // the way the app does.
  server = await createServer({
    appType: "custom",
    clearScreen: false,
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true },
    server: { hmr: false, middlewareMode: true, watch: null },
  });
  component = (await server.ssrLoadModule("/src/components/ProjectTree.tsx")) as TreeModule;
});

after(async () => {
  await server?.close();
});

function project(id: number, name: string, rootPath: string): Project {
  const at = "2026-10-14T12:00:00.000Z";
  return { id, name, rootPath, createdAt: at, lastOpenedAt: at };
}

const projects = [project(1, "halv", "/u/halv"), project(2, "web", "/u/web")];

function model(organization?: Pick<ProjectTreeState, "groups" | "projectGroups" | "projectOrder">) {
  return buildProjectTree({
    projects,
    workspaces: [],
    conversations: [],
    terminals: [],
    runningConversationIds: new Set<string>(),
    unviewedConversationIds: new Set<string>(),
    maxRowsPerWorkspace: 5,
    organization,
  });
}

function render(tree: ReturnType<typeof model>) {
  return renderToStaticMarkup(
    React.createElement(component.ProjectTree, {
      tree,
      collapsed: [],
      currentConversationId: null,
      currentWorkspaceId: null,
      onToggleRow: () => {},
      onSelectWorkspace: () => {},
      onOpenConversation: () => {},
      onFocusTerminal: () => {},
    }),
  );
}

/** The markup right before a project name, where its icon sits. */
function beforeName(html: string, name: string) {
  const end = html.search(new RegExp(`<span[^>]*>${name}<`));
  assert.ok(end >= 0, `the tree shows the project ${name}`);
  return html.slice(0, end);
}

test("each project row shows its colored initial right before its name", () => {
  const tree = model();
  const html = render(tree);
  for (const node of tree.projects) {
    const icon =
      `<span aria-hidden="true" class="project-tree-avatar" data-color="${node.avatar.color}">` +
      `${node.avatar.initial}</span>`;
    assert.ok(beforeName(html, node.project.name).endsWith(icon), `${node.project.name} has its icon`);
  }
});

test("the folder project of a group shows the folder icon right before its name", () => {
  const html = render(
    model({
      groups: [{ id: "g", name: "group", folderProjectId: 1 }],
      projectGroups: { "1": "g", "2": "g" },
      projectOrder: [],
    }),
  );
  assert.match(beforeName(html, "halv"), /class="project-tree-agent"[^>]*><svg(?:(?!<\/svg>).)*<\/svg><\/span>$/s);
  assert.match(beforeName(html, "web"), /class="project-tree-avatar"[^>]*>W<\/span>$/);
});

test("the stylesheet gives the project icon a size and a color", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const rule = css.match(/^\.project-tree-avatar \{([^}]*)\}/m)?.[1] ?? "";
  assert.match(rule, /\bwidth: 18px;/);
  assert.match(rule, /\bheight: 18px;/);
  assert.match(rule, /\bbackground: rgb\(var\(--avatar-color\)\);/);
  assert.doesNotMatch(rule, /display: none/);
});
