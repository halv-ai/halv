// Reads the accessibility tree. It never presses anything, except for "allow".
//   nc                      banners and controls of Notification Center (JSON lines, with frames)
//   app <pid>               the same for one process
//   exact <text>            the same as target, for an element whose text is exactly <text>
//   allow                   the "Allow" action of the permission prompt, as VoiceOver runs it
//   front                   the frontmost process
//   target <text>           centre of the Notification Center banner that holds <text>: "x y {element}"
const se = Application("System Events");
const safe = (f, d) => { try { const v = f(); return v === undefined ? d : v; } catch (e) { return d; } };
function dump(el, depth, path, out) {
  if (depth > 14 || out.length > 600) return;
  const kids = safe(() => el.uiElements(), []);
  kids.forEach((k, i) => {
    const p = `${path}.${i}`;
    out.push(JSON.stringify({
      path: p, role: safe(() => k.role(), ""), subrole: safe(() => k.subrole(), ""),
      title: safe(() => k.title(), ""), desc: safe(() => k.description(), ""),
      value: String(safe(() => k.value(), "") ?? "").slice(0, 160),
      pos: safe(() => k.position(), null), size: safe(() => k.size(), null),
      actions: safe(() => k.actions().map((a) => a.description()), []),
    }));
    dump(k, depth + 1, p, out);
  });
}
function run(argv) {
  const [cmd, a, b] = argv;
  if (cmd === "front") return safe(() => se.processes.whose({ frontmost: true })[0].name(), "?");
  if (cmd === "nc" || cmd === "app" || cmd === "target" || cmd === "exact") {
    const m = cmd !== "app"
      ? se.processes.whose({ bundleIdentifier: "com.apple.notificationcenterui" })
      : se.processes.whose({ unixId: Number(a) });
    if (m.length === 0) return cmd === "target" || cmd === "exact" ? "" : "no process";
    const out = [];
    dump(m[0], 0, "p", out);
    if (cmd === "target" || cmd === "exact") {
      const hits = out.map((l) => JSON.parse(l)).filter((e) => e.pos && e.size && e.size[0] > 0 && e.size[1] > 0
        && [e.title, e.desc, e.value].some((t) => cmd === "exact" ? String(t ?? "") === a : String(t ?? "").includes(a)));
      const banner = hits.filter((e) => /NotificationCenter(Banner|Alert)/.test(e.subrole));
      const area = (e) => e.size[0] * e.size[1];
      const hit = (banner.length ? banner : hits).sort((p, q) => area(p) - area(q))[0];
      if (!hit) return "";
      return `${Math.round(hit.pos[0] + hit.size[0] / 2)} ${Math.round(hit.pos[1] + hit.size[1] / 2)} ${JSON.stringify(hit)}`;
    }
    return out.join("\n");
  }
  if (cmd === "allow") {
    const walk = (el, d) => {
      for (const act of safe(() => el.actions(), [])) {
        const n = safe(() => act.description(), "") + " " + safe(() => act.name(), "");
        if (/(^|[^a-z'’] ?|Name:)Allow/.test(n) && !/Don.t/.test(n)) { act.perform(); return n; }
      }
      if (d > 12) return "";
      for (const k of safe(() => el.uiElements(), [])) { const r = walk(k, d + 1); if (r) return r; }
      return "";
    };
    const nc = se.processes.whose({ bundleIdentifier: "com.apple.notificationcenterui" });
    return nc.length ? walk(nc[0], 0) : "";
  }
  return "unknown command";
}
