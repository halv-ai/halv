// Interface text that is correct in a language although it is the same as in English.
// `pnpm untranslated` reads this list. Text that is not here needs a translation.
//
// Add an entry only when a speaker of the language writes the word in this way.
// Name the languages one by one. ALL is for names and for code, which no language changes.

import { localeDefinitions } from "../../src/i18n/config.ts";

const ALL = localeDefinitions.map(({ code }) => code).filter((code) => code !== "en");

/** Products, companies, protocols and plan names. */
const names = {
  "Anthropic API": ALL,
  "Apple": ALL,
  "Claude Code": ALL,
  "GLM": ALL,
  "GLM Coding Plan": ALL,
  "Google": ALL,
  "Halv Cloud": ALL,
  "Halv Engine": ["pt-BR", "de", "nl", "ja"],
  "Headroom: {count}": ["pt-BR", "es", "de", "it", "nl", "ko"],
  "Kimi Code": ALL,
  "MCP:": ALL,
  "Moonshot API": ALL,
  "OAuth": ALL,
  "OpenAI ChatGPT": ALL,
  "Ponytail": ALL,
  "RTK: {count}": ["pt-BR", "es", "de", "it", "nl", "ko"],
  "STDIO": ALL,
  "Streamable HTTP": ALL,
  "Z.ai Coding Plan": ALL,
  "xAI API": ALL,
};

/** Text that the user types or that code reads: paths, variables, CSS properties and units. */
const code = {
  "/Users/you/programming/repo": ALL,
  "NAME=value\nSECOND=value": ALL,
  "color {color}": ALL,
  "color {color}, margin {margin}px": ALL,
  "color {color}, padding {padding}px": ALL,
  "color {color}, padding {padding}px, margin {margin}px": ALL,
  "font-size {fontSize}px": ALL,
  "font-size {fontSize}px, color {color}": ALL,
  "font-size {fontSize}px, color {color}, margin {margin}px": ALL,
  "font-size {fontSize}px, color {color}, padding {padding}px": ALL,
  "font-size {fontSize}px, color {color}, padding {padding}px, margin {margin}px": ALL,
  "font-size {fontSize}px, margin {margin}px": ALL,
  "font-size {fontSize}px, padding {padding}px": ALL,
  "font-size {fontSize}px, padding {padding}px, margin {margin}px": ALL,
  "margin {margin}px": ALL,
  "padding {padding}px": ALL,
  "padding {padding}px, margin {margin}px": ALL,
  "v{version}": ALL,
  "{amount}d": ["pt-BR", "es", "nl"],
  "{amount}h": ["pt-BR"],
  "{size} KB": ALL,
  "↓ {done} MB": ["pt-BR", "es", "de", "it", "nl", "ja", "zh-CN", "zh-TW"],
};

/** Words that the language spells as English does, and terms that its glossary keeps. */
const words = {
  "1 terminal": ["pt-BR", "es", "fr", "nl"],
  "Accounts": ["nl"],
  "Active": ["fr"],
  "Agent · Auto": ["fr", "de", "nl"],
  "Assistant": ["fr"],
  "Browser": ["de", "it", "nl"],
  "Chat": ["pt-BR", "es", "de", "it", "nl"],
  "Chats": ["pt-BR", "es", "de", "nl"],
  "Checkpoints": ["de", "nl"],
  "Details": ["de", "nl"],
  "Dollars": ["fr", "nl"],
  "Enter: {action}": ["pt-BR", "nl", "ko"],
  "Error": ["es"],
  "General": ["es"],
  "Global": ["pt-BR", "es", "fr", "de"],
  "Input": ["it"],
  "Mobile": ["fr", "it"],
  "Name": ["de"],
  "Notifications": ["fr"],
  "Open in Halv": ["nl"],
  "Output": ["it"],
  "Plan {plan}": ["es"],
  "Provider": ["it"],
  "Proxy": ["pt-BR", "es", "fr", "de", "it", "nl"],
  "Pull request": ["pt-BR", "es", "fr", "it"],
  "RTK + crux (est.)": ["pt-BR", "es", "fr"],
  "Routing": ["de"],
  "Session · {window}": ["fr"],
  "Sessions": ["fr"],
  "System": ["de"],
  "Tabs in {workspace}": ["de"],
  "Terminal {number}": ["pt-BR", "es", "fr", "de", "nl"],
  "Test": ["it", "nl"],
  "Tokens": ["pt-BR", "es", "fr", "de", "nl"],
  "Updates": ["de", "nl"],
  "Workflow · {count} agents": ["fr", "nl"],
  "Workflow · {name} · {count} agents": ["fr", "nl"],
  "Workspace": ["pt-BR", "es", "fr", "de", "it", "nl"],
  "crux (est.)": ["pt-BR", "es", "fr"],
  "snapshot {id}": ["nl"],
  "wk": ["nl"],
  "worktree": ["pt-BR", "es", "fr", "it", "nl"],
  "{count} actions": ["fr"],
  "{count} terminals": ["nl"],
  "{source}: {amount} ({tokens} tokens)": ["pt-BR", "es", "nl"],
};

/** @type {Record<string, readonly string[]>} */
export const SAME_IN_TRANSLATION = { ...names, ...code, ...words };
