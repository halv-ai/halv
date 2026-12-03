// UI driver of scripts/smoke-signed-macos.mjs (JavaScript for Automation).
//
// Usage: osascript -l JavaScript driver.js <command> <args...>
//
// It reads and presses elements of the accessibility tree through System
// Events, like an assistive app. It needs the Accessibility permission for
// osascript (the GitHub macOS runner images grant it). It never changes app
// files or app settings.
//
// Commands:
//   tree <pid> [maxDepth]               print the tree as JSON lines
//   find <pid> <role|*> <regex>         print the first match, exit 1 if none
//   press <pid> <role|*> <regex>        AXPress on the first match
//   focus <pid> <role|*> <regex>        set AXFocused on the first match
//   type <pid> <text> [modifiers]       bring the app forward, type the text;
//                                       modifiers: command,shift,option,control
//   key <pid> <keyCode>                 bring the app forward, press one key
//   front <pid>                         bring the app forward
//   dialog <processName> <regex>        press a button in another process
//   gatekeeper [regex]                  press Open (or <regex>) in the
//                                       Gatekeeper first launch prompt
//   check                               prove access to the AX tree
//   windows <pid>                       print the window titles
//
// <regex> is a case-insensitive JavaScript regular expression. It matches the
// title, the description, the value or the name of an element.

ObjC.import("stdlib");

const se = Application("System Events");

function fail(message) {
  console.log(message);
  $.exit(1);
}

function processByPid(pid) {
  const matches = se.processes.whose({ unixId: Number(pid) });
  if (matches.length === 0) {
    fail(`no process with pid ${pid}`);
  }
  return matches[0];
}

function processByName(name) {
  const matches = se.processes.whose({ name: name });
  if (matches.length === 0) {
    return null;
  }
  return matches[0];
}

function safe(fn, fallback) {
  try {
    const value = fn();
    return value === undefined ? fallback : value;
  } catch (error) {
    return fallback;
  }
}

function text(value) {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

// Reads the attributes of all children of one element with one Apple event
// per attribute. Falls back to one call per child when a bulk call fails.
function children(element) {
  const list = safe(() => element.uiElements, null);
  if (!list) {
    return [];
  }
  const count = safe(() => list.length, 0);
  if (count === 0) {
    return [];
  }
  const bulk = (name) => {
    const values = safe(() => list[name](), null);
    if (Array.isArray(values) && values.length === count) {
      return values;
    }
    const each = [];
    for (let i = 0; i < count; i += 1) {
      each.push(safe(() => list[i][name](), null));
    }
    return each;
  };
  const roles = bulk("role");
  const titles = bulk("title");
  const descriptions = bulk("description");
  const values = bulk("value");
  const names = bulk("name");
  const enabled = bulk("enabled");
  const result = [];
  for (let i = 0; i < count; i += 1) {
    result.push({
      ref: list[i],
      role: text(roles[i]),
      title: text(titles[i]),
      description: text(descriptions[i]),
      value: text(values[i]).slice(0, 200),
      name: text(names[i]),
      enabled: enabled[i] !== false,
    });
  }
  return result;
}

function labelOf(node) {
  return [node.title, node.description, node.name, node.value]
    .filter((part) => part)
    .join(" | ");
}

// Walk over all windows of the process, depth-first (reading order) or
// breadth-first. A search is breadth-first: the buttons of a dialog sit near
// the top, and a file browser below them can hold thousands of elements.
// `visit` returns true to stop the walk.
function walk(proc, maxDepth, visit, breadthFirst = false) {
  const windows = children(proc).filter((node) => node.role === "AXWindow");
  const queue = windows.map((node, i) => ({ node, depth: 0, path: `w${i}` }));
  while (queue.length > 0) {
    const { node, depth, path } = queue.shift();
    if (visit(node, depth, path)) {
      return true;
    }
    if (depth < maxDepth) {
      const kids = children(node.ref).map((kid, i) => ({
        node: kid,
        depth: depth + 1,
        path: `${path}.${i}`,
      }));
      if (breadthFirst) {
        queue.push(...kids);
      } else {
        queue.unshift(...kids);
      }
    }
  }
  return false;
}

function findFirst(proc, role, pattern) {
  const regex = new RegExp(pattern, "i");
  let found = null;
  walk(proc, 40, (node) => {
    if (role !== "*" && node.role !== role) {
      return false;
    }
    if (!node.enabled && node.role === "AXButton") {
      return false;
    }
    if ([node.title, node.description, node.name, node.value].some((part) => part && regex.test(part))) {
      found = node;
      return true;
    }
    return false;
  }, true);
  return found;
}

function bringForward(proc) {
  safe(() => {
    proc.frontmost = true;
  }, null);
  delay(0.3);
}

function run(argv) {
  const [command, ...args] = argv;
  switch (command) {
    case "tree": {
      const proc = processByPid(args[0]);
      const maxDepth = Number(args[1] || 40);
      const lines = [];
      walk(proc, maxDepth, (node, depth, path) => {
        lines.push(
          JSON.stringify({
            path,
            depth,
            role: node.role,
            label: labelOf(node),
            enabled: node.enabled,
          }),
        );
        return false;
      });
      return lines.join("\n");
    }
    case "find":
    case "press":
    case "focus": {
      const proc = processByPid(args[0]);
      const node = findFirst(proc, args[1], args[2]);
      if (!node) {
        fail(`not found: ${args[1]} /${args[2]}/`);
      }
      if (command === "press") {
        node.ref.actions.byName("AXPress").perform();
      } else if (command === "focus") {
        bringForward(proc);
        safe(() => {
          node.ref.focused = true;
        }, null);
      }
      return `${node.role} ${labelOf(node)}`;
    }
    case "type": {
      const proc = processByPid(args[0]);
      bringForward(proc);
      const modifiers = (args[2] || "")
        .split(",")
        .filter((name) => name)
        .map((name) => `${name} down`);
      if (modifiers.length > 0) {
        se.keystroke(args[1], { using: modifiers });
      } else {
        se.keystroke(args[1]);
      }
      return "typed";
    }
    case "key": {
      const proc = processByPid(args[0]);
      bringForward(proc);
      se.keyCode(Number(args[1]));
      return "key";
    }
    case "front": {
      bringForward(processByPid(args[0]));
      return "front";
    }
    case "dialog": {
      const proc = processByName(args[0]);
      if (!proc) {
        fail(`no process named ${args[0]}`);
      }
      const node = findFirst(proc, "AXButton", args[1]);
      if (!node) {
        fail(`not found in ${args[0]}: /${args[1]}/`);
      }
      node.ref.actions.byName("AXPress").perform();
      return `${node.role} ${labelOf(node)}`;
    }
    case "gatekeeper": {
      // The first launch prompt of a downloaded app ("... is an app
      // downloaded from the Internet. Are you sure you want to open it?").
      // CoreServicesUIAgent shows it; other processes are a fallback.
      const prompt = /downloaded from the Internet/i;
      const named = processByName("CoreServicesUIAgent");
      const candidates = named ? [named] : [];
      if (!named) {
        for (const proc of se.processes()) {
          if (safe(() => proc.windows.length, 0) > 0) {
            candidates.push(proc);
          }
        }
      }
      for (const proc of candidates) {
        if (!findFirst(proc, "*", prompt.source)) {
          continue;
        }
        const button = findFirst(proc, "AXButton", args[0] || "^Open$");
        if (button) {
          button.ref.actions.byName("AXPress").perform();
          return `pressed ${labelOf(button)} in ${safe(() => proc.name(), "?")}`;
        }
      }
      fail("no Gatekeeper prompt");
      return "";
    }
    case "check": {
      // Proves that this process may read the accessibility tree.
      const dock = processByName("Dock");
      if (!dock) {
        fail("no Dock process");
      }
      return `Dock has ${children(dock).length} top elements`;
    }
    case "windows": {
      const proc = processByPid(args[0]);
      return children(proc)
        .filter((node) => node.role === "AXWindow")
        .map((node) => `window: ${labelOf(node)}`)
        .join("\n");
    }
    default:
      fail(`unknown command: ${command}`);
  }
  return "";
}
