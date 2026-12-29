#!/usr/bin/env python3
"""drive.py <case> <out> <app> <unused>: the Settings item of the macOS app menu and Cmd+Comma. Based on qa-tab-press/drive.py.

The app is not changed. Input is real pointer and key events, output is the accessibility tree and the screen."""
import glob, json, os, re, shutil, sqlite3, subprocess as sp, sys, time, traceback
CASE, O, DMG, OLD = sys.argv[1:5]
NEWV, OLDV = os.environ["NEW_VERSION"], os.environ["OLD_VERSION"]
Q = os.path.dirname(os.path.abspath(__file__)); BIN = os.environ["TOOLS"]; T = os.environ["RUNNER_TEMP"]
H = "/private/tmp/qa/h"; APP = "/Applications/Halv.app"; DATA = H + "/Library/Application Support/ai.halv.app"; DB = DATA + "/halv.sqlite3"
F, R, L, A = "QA2965-FIRST", "QA2965-RETRY", "QA2965-TAIL", "QA2965-AFTER"
results, shots, T0 = [], 0, time.time()


def log(*a): print("[%s]" % time.strftime("%T"), *a, flush=True)
def cmd(*a, t=60):
    try: r = sp.run(a, text=True, capture_output=True, timeout=t); return r.returncode, (r.stdout + r.stderr).strip()
    except sp.TimeoutExpired: return 124, "timeout"
def check(name, ok, got=""):
    results.append(dict(case=CASE, check=name, ok=bool(ok), got=got)); log("PASS" if ok else "FAIL", name, "|", json.dumps(got, ensure_ascii=False, default=str)[:1500]); return ok
def info(name, got=""): results.append(dict(case=CASE, check=name, ok=None, got=got)); log("INFO", name, "|", json.dumps(got, ensure_ascii=False, default=str)[:3000])
def wait(fn, t, what, every=.4):
    end = time.time() + t
    while time.time() < end:
        v = fn()
        if v: return v
        time.sleep(every)
    raise AssertionError("no %s within %d s" % (what, t))


# --- the app process
def ps(): return [(int(p), c) for p, c in (l.split(None, 1) for l in cmd("ps", "-axo", "pid=,comm=")[1].splitlines() if len(l.split(None, 1)) == 2)]
def pid(): return next((p for p, c in ps() if c.endswith("Halv.app/Contents/MacOS/halv")), None)
def qax(*a, t=30): return cmd(BIN + "/qax", *map(str, a), t=t)
def tree():
    p = pid()
    if not p: return []
    out = []
    for l in qax("dump", p)[1].splitlines():
        try: out.append(json.loads(l))
        except ValueError: pass
    return out
def snap(label):
    global shots; shots += 1; n = "%s/%02d-%s" % (O, shots, re.sub(r"[^\w.-]+", "-", label)); cmd("screencapture", "-x", n + ".png"); t = tree()
    with open(n + ".ax.jsonl", "w") as f: f.writelines(json.dumps(r, ensure_ascii=False) + "\n" for r in t)
    return t
def names(r): return [r[k] for k in ("title", "desc", "value") if r[k]]
def find(role, rx, t=None): return next((r for r in (tree() if t is None else t) if role in ("*", r["role"]) and r["enabled"] and any(re.search(rx, x) for x in names(r))), None)
def text(t=None): return "\n".join(x for r in (tree() if t is None else t) for x in names(r))
def front():
    p = pid(); qax("front", p); time.sleep(.3)
    if qax("who")[1].split(" ")[0] != str(p): cmd("open", "-a", APP); time.sleep(.8)
def press(role, rx, wait_s=15):
    end = time.time() + wait_s
    while True:
        c, out = qax("press", pid() or 0, role, rx)
        if c == 0: log("press", out); time.sleep(1); return True
        if time.time() > end: log("press failed:", role, rx, out); return False
        time.sleep(.5)
def must(role, rx, wait_s=15):
    if not press(role, rx, wait_s): snap("missing"); raise AssertionError("no element %s /%s/" % (role, rx))
def pointer(kind, r, dx=.5): x = r["x"] + r["w"] * dx if dx <= 1 else r["x"] + r["w"] - dx; front(); qax(kind, x, r["y"] + r["h"] / 2); time.sleep(.6)
def key(code, mods=""): qax("key", code, mods); time.sleep(.3)
RETURN, ESC, KA, KG, KQ, COMMA = 36, 53, 0, 5, 12, 43


def install(dmg, label):
    """Like a user: the DMG has the quarantine of a download, and Finder copies the app over the one that is there."""
    m = T + "/mnt"; os.makedirs(m, exist_ok=True)
    cmd("xattr", "-w", "com.apple.quarantine", "0083;%x;Safari;8D3B0E52-0000-4000-8000-%012d" % (int(time.time()), int(time.time())), dmg)
    c, out = cmd("hdiutil", "attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", m, dmg, t=180); assert c == 0, out
    there = os.path.exists(APP)
    c, out = cmd("osascript", "-e", 'tell application "Finder" to duplicate (POSIX file "%s/Halv.app" as alias) to (POSIX file "/Applications" as alias) replacing yes' % m, t=180); how = "Finder"
    if c or not os.path.exists(APP): log("Finder:", out); how = "ditto"; shutil.rmtree(APP, ignore_errors=True); cmd("ditto", m + "/Halv.app", APP, t=180)
    cmd("hdiutil", "detach", m, "-force")
    v = cmd("/usr/libexec/PlistBuddy", "-c", "Print :CFBundleShortVersionString", APP + "/Contents/Info.plist")[1]
    info("installed " + label, {"version": v, "copied by": how, "replaced an installed app": there, "quarantine": cmd("xattr", "-p", "com.apple.quarantine", APP)[1]}); return v


def profile():
    sweep(); shutil.rmtree(H, ignore_errors=True)
    for d in ("Library/Application Support", "tmp", ".qa/bin", "alpha", ".gemini/antigravity-cli"): os.makedirs(H + "/" + d)
    for c, n in (("fake-claude", "claude"), ("fake-agy", "agy")): shutil.copy(Q + "/" + c, H + "/.qa/bin/" + n); os.chmod(H + "/.qa/bin/" + n, 0o755)
    # Placeholder sign-in markers. No real credential.
    for f, v in {".claude.json": '{"oauthAccount":{"emailAddress":"qa@halv-qa.invalid","organizationUuid":"00000000-0000-4000-8000-000000000000","organizationName":"QA fixture"}}',
                 ".gemini/settings.json": '{"security":{"auth":{"selectedType":"oauth-personal"}}}', ".gemini/oauth_creds.json": '{"refresh_token":"qa-fixture-not-a-token"}',
                 ".gemini/antigravity-cli/settings.json": "{}", "alpha/README.md": "# alpha\n", "claude-fixture.log": ""}.items():
        with open(H + "/" + f, "w") as h: h.write(v)
    for rc in (".zshenv", ".zprofile", ".zshrc", ".bash_profile", ".profile"):
        with open(H + "/" + rc, "w") as h: h.write('export PATH="%s/.qa/bin:$PATH"\n' % H)
    for a in (["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "init"]): cmd("git", "-C", H + "/alpha", *a)


def start(label="start"):
    env = {"HOME": H, "CFFIXED_USER_HOME": H, "TMPDIR": H + "/tmp/", "PATH": H + "/.qa/bin:/usr/bin:/bin:/usr/sbin:/sbin", "SHELL": "/bin/zsh", "LANG": "en_US.UTF-8"}
    assert not pid(), "an app process is still there"
    c, out = cmd("open", "-n", "-F", *sum((["--env", "%s=%s" % x] for x in env.items()), []), "--stdout", O + "/app.log", "--stderr", O + "/app.log", "-a", APP); log("open:", c, out)
    end = time.time() + 180; seen = None; asked = False
    while time.time() < end:
        if not pid() or not tree():
            c, out = cmd("osascript", "-l", "JavaScript", os.environ["GITHUB_WORKSPACE"] + "/scripts/smoke-signed-macos/driver.js", "gatekeeper", t=60)
            if c == 0: asked = True; log("Gatekeeper prompt answered:", out)
        p = pid(); assert not (seen and not p), "the app process %s ended before its first window" % seen; seen = p or seen
        if p and any(r["role"] in ("AXButton", "AXTextArea") and r["d"] > 4 for r in tree()): break
        time.sleep(1)
    else: snap("no-window"); raise AssertionError("the app showed no window within 180 s")
    time.sleep(5); log(label, "pid", pid(), dict(ps()).get(pid()), "Gatekeeper asked:", asked); return asked


def sweep():
    """Ends the app, its supervisor and the test CLIs."""
    for x in ("Halv.app/Contents/MacOS/", H + "/.qa/bin/"): cmd("pkill", "-9", "-f", x)
    time.sleep(1.5)
def kill9(): p = pid(); os.kill(p, 9); log("SIGKILL", p); wait(lambda: not pid(), 10, "end of the process", .05); sweep()
def quit_():
    front(); key(KQ, "cmd"); end = time.time() + 25
    while time.time() < end and pid():
        time.sleep(1)
        if pid() and time.time() > end - 20: qax("press", pid() or 0, "AXButton", "^(Quit|Quit Halv|Quit anyway)$")
    ok = not pid(); check("Command-Q ends the app", ok); 
    if not ok: snap("still-running")
    sweep()


def crashes():
    out = []
    for d in (os.path.expanduser("~/Library/Logs/DiagnosticReports"), "/Library/Logs/DiagnosticReports", H + "/Library/Logs/DiagnosticReports"):
        for f in glob.glob(d + "/*"):
            if "halv" in os.path.basename(f).lower() and os.path.getmtime(f) > T0: out.append(f); shutil.copy(f, O)
    return out


# --- the screens
def onboard():
    """The first screens of a new profile, up to the launcher of the project. The guided first task is skipped."""
    folder, end = False, time.time() + 240
    while time.time() < end:
        assert pid(), "the app ended during the first screens"
        t = snap("first-screens")
        for rx in ("^No thanks$", "^Keep going without it$", "Let.s try it on my project", "Choose my first task", "I.ll start with my own question", "^Skip for now$"):
            if find("AXButton", rx, t): press("AXButton", rx, 3); break
        else:
            pick = next((rx for rx in ("^New project$", "^Choose a project folder") if find("AXButton", rx, t)), None)
            if not folder and pick:
                press("AXButton", pick, 3); time.sleep(2.5); front(); key(KG, "cmd,shift"); time.sleep(1.5); qax("text", H + "/alpha"); time.sleep(1); key(RETURN); time.sleep(2); snap("folder-panel")
                if not press("AXButton", "^Open$", 4): key(RETURN)
                time.sleep(3); folder = bool(db("select 1 from projects where root_path like '%/alpha'")); log("project added:", folder); continue
            if folder and (find("AXPopUpButton", "^New tab$", t) or find("AXButton", "Text conversation", t) or find("AXTextArea", "^Message$", t)): return
            time.sleep(2)
    raise AssertionError("the first screens did not reach the workspace")
def open_item(rx):
    """From the launcher of an empty workspace, or from the New tab menu."""
    if tabs() or not press("AXButton", rx, 2): must("AXPopUpButton", "^New tab$"); must("AXMenuItem", rx)
    time.sleep(2.5)
def tabs(t=None): return [r for r in (tree() if t is None else t) if "workspace-tab" in r["cls"].split() and r["w"] > 0]
def titles(t=None): return [(r["title"] or r["desc"]) for r in tabs(t)]
def box(t=None): return next((r for r in (tree() if t is None else t) if r["role"] == "AXTextArea" and "Message" in (r["title"], r["desc"])), None)
def fill(s, clear=False):
    b = wait(box, 30, "composer"); pointer("click", b)
    if clear: key(KA, "cmd"); key(51)
    qax("text", s); time.sleep(.5)
def send(s="", clear=False): fill(s, clear); key(RETURN)
def ui():
    t = tree(); b = box(t); rows = [r for r in t if r["role"] == "AXButton" and "Remove queued message" in names(r)]
    q = [next((x["value"] for x in t if x["role"] == "AXStaticText" and x["value"].lower() not in ("queued", "edit", "×") and abs(x["y"] + x["h"] / 2 - r["y"] - r["h"] / 2) < 8 and x["x"] < r["x"]), "?") for r in sorted(rows, key=lambda r: r["y"])]
    return {"queue": q, "box": (b or {}).get("value"), "held": "The first message did not send. The queue waits" in text(t), "running": bool(find("AXButton", "^Stop response$", t))}
def settings_open(): return bool(find("*", "^(Settings categories|Close settings)$")) or "Current version" in text()
def open_settings():
    """Cmd+comma is left to the shell while a terminal has the focus, so the command palette is the second way in."""
    front(); key(COMMA, "cmd"); time.sleep(2)
    if settings_open(): return "Cmd+comma"
    press("AXButton", "^Commands$", 5); time.sleep(1); qax("text", "settings"); time.sleep(1.5); snap("palette"); key(RETURN); time.sleep(2); return "command palette" if settings_open() else None
def version_shown(want):
    how = open_settings()
    if "Current version" not in text(): press("AXButton", "^System", 8)
    time.sleep(1.5); t = snap("settings-version"); allt = text(t); m = re.search(r"Current version\s+(\S+)", allt)
    check("Settings shows version " + want, "Current version" in allt and want in allt, {"opened with": how, "line": m and m[0]}); key(ESC); time.sleep(1.5)
    if settings_open(): press("AXButton", "^Close( settings)?$", 3); snap("settings-left-open")
def tab(rx):
    """Selects a tab with the pointer. The accessibility press action closes a tab here, see ax_press_on_a_tab."""
    r = wait(lambda: next((x for x in tabs() if any(re.search(rx, n) for n in names(x))), None), 15, "tab " + rx); pointer("click", r, .3); time.sleep(2)
def ax_press_on_a_tab():
    n0, r0 = titles(), db("select id,title,archived_at from conversations order by id"); press("AXRadioButton", re.escape(n0[0]), 5); time.sleep(3); snap("ax-press-on-a-tab")
    info("accessibility press on a tab (not a gate)", {"tabs before": n0, "after": titles(), "conversations before": r0, "after the press": db("select id,title,archived_at from conversations order by id"), "messages kept": len(rows()["messages"])})


# --- the profile on disk
def db(q, *p):
    if not os.path.exists(DB): return []
    c = sqlite3.connect("file:%s?mode=ro" % DB.replace(" ", "%20"), uri=True, timeout=10)
    try: return c.execute(q, p).fetchall()
    finally: c.close()
def rows():
    return {"projects": db("select id,name,root_path from projects order by id"), "conversations": db("select id,title,project_id,draft from conversations order by id"),
            "messages": db("select conversation_id,role,content from messages order by rowid"), "held_queues": [(c, [x["text"] for x in json.loads(q)]) for c, q in db("select conversation_id,queue from held_queues order by 1")]}
def state(cid):
    q = db("select queue from held_queues where conversation_id=?", cid); d = db("select draft from conversations where id=?", cid)
    return {"history": [x[0] for x in db("select content from messages where role='user' and conversation_id=? order by rowid", cid)], "queue": [x["text"] for x in json.loads(q[0][0])] if q else [], "draft": (d[0][0] or "") if d else ""}
def cli(): return open(H + "/claude-fixture.log").read()
def cli_pids(): return {int(x) for x in re.findall(r"pid=(\d+) ", cli())}
def prompts(skip=()):
    out = []
    for l in cli().splitlines():
        m = re.match(r"\S+ pid=(\d+) prompt #\d+ \[[^]]*\] (.*)$", l)
        if m and int(m[1]) not in skip: s = re.findall(r"QA2965-[A-Z0-9]+", json.loads(m[2])); out.append(s[-1] if s else m[2][:80])
    return out
def ctl(**kw):
    for k, v in kw.items():
        p = H + "/" + {"startup": ".fake-startup-delay", "delay": ".fake-claude-delay", "hold": ".fake-claude-hold", "fail": ".fake-claude-fail"}[k]
        if v is None: os.path.exists(p) and os.remove(p)
        else: open(p, "w").write(str(v))
def alive(label): check(label + ": the app is still running", bool(pid()))


# --- the start of a case
def put(app):
    shutil.rmtree(APP, ignore_errors=True); c, out = cmd("ditto", app, APP, t=180); assert c == 0, out
    cmd("xattr", "-dr", "com.apple.quarantine", APP)
    info("app", {"version": cmd("/usr/libexec/PlistBuddy", "-c", "Print :CFBundleShortVersionString", APP + "/Contents/Info.plist")[1], "sha256": cmd("shasum", "-a", "256", APP + "/Contents/MacOS/halv")[1], "macOS": cmd("sw_vers", "-productVersion")[1]})
def terminal():
    n = titles(); open_item("^(New )?Terminal"); wait(lambda: len(titles()) > len(n), 20, "terminal tab"); time.sleep(4); return next(x for x in titles() if x not in n)

# --- the app menu
S_OPT = 1
def appmenu():
    """The items of the app submenu: title, key and modifiers. AXMenuItemCmdModifiers: 0 is Cmd, 1 Shift, 2 Option, 4 Control, 8 no Cmd."""
    out = []
    for l in qax("menubar", pid() or 0)[1].splitlines():
        try: out.append(json.loads(l))
        except ValueError: pass
    return out
def item(): return next((i for i in appmenu() if i["title"] == "Settings…"), None)
def chord(i): return i and (i["char"], i["mods"] if i["char"] else None)
def menu_photo(label):
    front(); qax("openmenu", pid()); time.sleep(1); snap(label); key(ESC); time.sleep(.6)
def choose(): c, out = qax("menupress", pid(), "Settings…"); log("menu item:", c, out); time.sleep(1.5)
def watch(t=2.5):
    """The changes of the Settings panel after a key press. One opening gives one change."""
    seen, end = [], time.time() + t
    while time.time() < end:
        o = settings_open()
        if not seen or seen[-1] != o: seen.append(o)
    return seen
def shoot(code=COMMA, mods="cmd", t=2.5): front(); before = settings_open(); qax("key", code, mods); return [before] + [x for i, x in enumerate(watch(t)) if i or x != before]
def second_press():
    """Settings is open and Tab moves the focus off Close. A panel that closes and opens again puts the focus back on Close."""
    key(48); a = focused(); s = shoot(); return {"Settings": s, "focus before": a, "focus after": focused()}
def close_settings():
    for _ in range(3):
        if not settings_open(): return True
        key(ESC); time.sleep(1)
    return not settings_open()
def focused(): return next((names(r) or [r["role"]] for r in tree() if r["focused"] and r["role"] in ("AXTextArea", "AXTextField", "AXButton", "AXRadioButton")), None)
def early(label, code=COMMA, mods="cmd"):
    """Presses the chord as soon as the process has a menu bar, before the page is ready."""
    env = {"HOME": H, "CFFIXED_USER_HOME": H, "TMPDIR": H + "/tmp/", "PATH": H + "/.qa/bin:/usr/bin:/bin:/usr/sbin:/sbin", "SHELL": "/bin/zsh", "LANG": "en_US.UTF-8"}
    t0 = time.time(); cmd("open", "-n", "-F", *sum((["--env", "%s=%s" % x] for x in env.items()), []), "--stdout", O + "/app.log", "--stderr", O + "/app.log", "-a", APP)
    wait(lambda: pid() and len(appmenu()) > 3 and qax("who")[1].split(" ")[0] == str(pid()), 60, "menu bar", .05)
    ready = any(r["role"] == "AXButton" and r["d"] > 4 for r in tree()); at = time.time() - t0; i = item(); qax("key", code, mods); snap(label + "-pressed")
    end = time.time() + 40
    while time.time() < end and not any(r["role"] == "AXButton" and r["d"] > 4 for r in tree()): time.sleep(.3)
    time.sleep(6); snap(label + "-loaded"); return {"seconds after open": round(at, 2), "page ready at the press": ready, "menu item at the press": chord(i), "tabs": titles(), "Settings open": settings_open()}
def world():
    profile(); start(); onboard()
    info("app menu", [(i["title"], chord(i)) for i in appmenu()]); menu_photo("app-menu")
    open_item("Text conversation"); send(F); wait(lambda: db("select 1 from messages where role='assistant'"), 90, "answer"); time.sleep(3)
def in_terminal():
    """Cmd+Comma while a program in the terminal reads the keyboard. Returns the panel changes and what the program got."""
    t = terminal(); pointer("click", wait(lambda: find("AXTextArea", "Terminal input"), 20, "terminal input"), .5); qax("text", "cat -v > ~/keys"); key(RETURN); time.sleep(1); f = focused()
    s = shoot(); snap("terminal-command-comma"); closed = close_settings(); time.sleep(1); f2 = focused(); qax("text", "x"); key(RETURN); key(2, "ctrl"); time.sleep(1.5)
    return t, {"focus": f, "Settings": s, "closed with Escape": closed, "focus after Escape": f2, "the program got": open(H + "/keys").read()}
def panel(q="Open application settings"):
    """The palette opens the panel: macOS gives Cmd+Shift+/ to its Help menu."""
    front(); must("AXButton", "^Commands$"); time.sleep(1); qax("text", "shortcuts"); time.sleep(1.2); key(RETURN); time.sleep(1.5); find("AXButton", "^Close keyboard shortcuts$") or snap("no-shortcuts-panel")
    r = field()
    if r: pointer("click", r)
    qax("text", q); time.sleep(1.2)
def field(): return next((x for x in tree() if x["role"] == "AXTextField" and "min-w-64" in x["cls"].split()), None)  # not the search of the sidebar, behind the panel
def search(q): pointer("click", field()); key(KA, "cmd"); qax("text", q); time.sleep(1.2)
def record(shown, code, mods, want):
    """Clicks the recorder that shows a chord, presses a new one, and checks what the recorder shows."""
    must("AXButton", shown); time.sleep(.6); key(code, mods); time.sleep(.8); ok = bool(find("AXButton", want)); check("the recorder takes " + want, ok, [n for r in tree() if r["role"] == "AXButton" for n in names(r) if re.search("[⌘⌃⌥⇧]", n) or "already" in n]); return ok
def sidebar(t): return "closed" if find("AXButton", "^Expand sidebar$", t) else "open" if find("AXButton", "^Collapse sidebar$", t) else "?"
def look():
    t = tree(); return [bool(find("*", "^(Settings categories|Close settings)$", t)) or "Current version" in text(t), sidebar(t)]
def both(code, mods, t=2.5):
    """The changes of [Settings is open, sidebar] after one key press."""
    front(); seen = [look()]; qax("key", code, mods); end = time.time() + t
    while time.time() < end:
        o = look()
        if o != seen[-1]: seen.append(o)
    return seen
def click_item(label):
    """Opens the app menu and clicks Settings… with the pointer."""
    front(); qax("openmenu", pid()); time.sleep(1); f = qax("menuframe", pid(), "Settings…")[1]; snap(label); x, y, w, h = map(float, f.split()[-4:]); assert w > 10 and h > 5, f
    qax("click", x + w / 2, y + h / 2); time.sleep(1.8); return f
def got(code, mods):
    """What a program in the focused terminal gets, and the changes of [Settings, sidebar]."""
    qax("text", "cat -v > ~/keys"); key(RETURN); time.sleep(1); s = both(code, mods); f = focused(); close_settings(); qax("text", "x"); key(RETURN); key(2, "ctrl"); time.sleep(1.5); return {"changes": s, "focus": f, "the program got": open(H + "/keys").read()}
def go(i): pointer("click", tabs()[i], .3); time.sleep(1.8)
def visible(): return {"focus": focused(), "tabs": titles(), "Message on screen": bool(find("AXTextArea", "^Message$")), "terminal on screen": bool(find("AXTextArea", "Terminal input"))}
def save(label): must("AXButton", "^Save shortcuts$"); time.sleep(1.5); snap(label)
def leave_panel(): press("AXButton", "^Close keyboard shortcuts$", 4); time.sleep(1)


def before():
    put(DMG); world(); check("control: the app menu has no Settings item", appmenu() and not item(), len(appmenu()))
    pointer("click", box()); info("control: Cmd+Comma in the composer", shoot()); info("control: Cmd+Comma while Settings is open", second_press()); close_settings()
    t, r = in_terminal(); check("control: Cmd+Comma in a terminal does nothing", r["Settings"] == [False], r)
    quit_(); r = early("early"); check("control: Cmd+Comma right after the start is lost", not r["Settings open"], r); close_settings(); quit_()
    start("restored terminal"); info("focus after the start", focused()); info("control: Cmd+Comma with no click after the start", shoot()); snap("start-command-comma"); close_settings(); alive("control"); quit_()


def after():
    put(DMG); world(); m = appmenu(); n = [i["title"] for i in m]
    check("the app menu has Settings… with Cmd+Comma", chord(item()) == (",", 0), chord(item())); check("Settings… comes after Check for Updates… in its own group", n[1:5] == ["Check for Updates…", "", "Settings…", ""], n)
    pointer("click", box()); f = focused(); s = shoot(); snap("composer-command-comma"); check("Cmd+Comma in the composer opens Settings one time", s == [False, True], {"focus": f, "Settings": s})
    info("Cmd+Comma while Settings is open", second_press()); close_settings()
    qax("text", ""); choose(); snap("menu-item"); check("the menu item opens Settings", settings_open()); choose(); check("the menu item keeps an open Settings open", settings_open()); check("Escape closes Settings", close_settings())
    t, r = in_terminal(); check("Cmd+Comma in a terminal opens Settings one time", r["Settings"] == [False, True], r); check("the program in the terminal does not get the key", r["the program got"] == "x\n", r["the program got"])
    quit_(); r = early("early"); check("Cmd+Comma right after the start opens Settings", r["Settings open"], r); check("Escape closes it and it stays closed", close_settings() and watch(4) == [False]); f = focused(); check("the focus goes to the terminal", bool(f) and "Terminal input" in f, f); quit_()
    start("restored terminal"); f = focused(); s = shoot(); snap("start-command-comma"); check("Cmd+Comma with no click after the start opens Settings one time", s == [False, True], {"focus": f, "Settings": s}); close_settings()
    # The recorder gets the chord that the menu has.
    panel(); snap("shortcuts-panel"); check("the item has no key while the shortcuts panel is open", bool(item()) and not item()["char"], item()); must("AXButton", "^⌘,$"); time.sleep(.6); check("the recorder waits for keys", bool(find("AXButton", "^Press keys"))); s = shoot(); snap("recorded-default")
    check("the recorder gets Cmd+Comma and Settings stays closed", s == [False] and bool(find("AXButton", "^⌘,$")), s)
    if not find("AXButton", "^Close keyboard shortcuts$"): close_settings(); panel()
    must("AXButton", "^⌘,$"); time.sleep(.6); key(S_OPT, "cmd,alt"); time.sleep(.6); check("the recorder shows the new shortcut", bool(find("AXButton", "^⌘⌥S$"))); leave_panel(); check("a shortcut that is not saved does not change the menu", chord(item()) == (",", 0), chord(item()))
    panel(); must("AXButton", "^⌘,$"); time.sleep(.6); key(S_OPT, "cmd,alt"); time.sleep(.6); save("saved-custom"); leave_panel()
    check("the menu follows the new shortcut", chord(item()) == ("S", 2), chord(item())); n = [i["title"] for i in appmenu()]; check("the item keeps its place", n[3] == "Settings…" and n.count("Settings…") == 1, n); menu_photo("app-menu-custom")
    t = terminal(); f = focused(); s = shoot(S_OPT, "cmd,alt"); check("the new shortcut opens Settings one time in a terminal", s == [False, True], {"focus": f, "Settings": s}); close_settings(); s = shoot(); check("the old Cmd+Comma does nothing", s == [False], s)
    pointer("click", tabs()[0], .3); time.sleep(1.5); pointer("click", wait(box, 15, "composer")); s = shoot(S_OPT, "cmd,alt"); check("the new shortcut opens Settings one time in the composer", s == [False, True], s); close_settings()
    quit_(); r = early("early-custom", S_OPT, "cmd,alt"); check("the menu has the saved shortcut after a restart", chord(item()) == ("S", 2), chord(item())); check("the saved shortcut works right after the start", r["Settings open"], r); close_settings()
    panel(); must("AXButton", "^Unassign$"); time.sleep(.5); save("saved-unassigned"); leave_panel(); check("an unassigned action leaves no key on the item", bool(item()) and not item()["char"], item())
    s = shoot(S_OPT, "cmd,alt"); check("the removed shortcut does nothing", s == [False], s); choose(); check("the item without a key still opens Settings", settings_open()); close_settings()
    panel(); must("AXButton", "^Reset$"); time.sleep(.5); save("saved-default"); leave_panel(); check("Reset gives Cmd+Comma back to the item", chord(item()) == (",", 0), chord(item()))
    panel(); s = shoot(); check("Cmd+Comma does nothing while the shortcuts panel is open", s == [False] and bool(find("AXButton", "^Close keyboard shortcuts$")), s); choose(); check("the menu item replaces the shortcuts panel with Settings", settings_open() and not find("AXButton", "^Close keyboard shortcuts$")); snap("panel-replaced"); check("the item has its key again", chord(item()) == (",", 0), chord(item())); close_settings(); alive("fix"); quit_()


def swapped(where, focus_box=True):
    """Settings on Ctrl+Comma, Toggle sidebar on Cmd+Comma: each key does its own action one time."""
    if focus_box: pointer("click", wait(box, 15, "composer"))
    a = sidebar(tree()); b = {"open": "closed", "closed": "open"}.get(a); f = focused()
    s = both(COMMA, "ctrl"); snap(where + "-ctrl-comma"); check(where + ": Ctrl+Comma opens Settings one time and leaves the sidebar (the tree hides it behind the dialog)", s in ([[False, a], [True, a]], [[False, a], [True, "?"]]), {"focus": f, "changes": s}); check(where + ": Settings closes and the sidebar is the same", close_settings() and sidebar(tree()) == a, sidebar(tree()))
    s = both(COMMA, "cmd"); snap(where + "-cmd-comma"); check(where + ": Cmd+Comma changes the sidebar one time and leaves Settings closed", s == [[False, a], [False, b]], s)
    s = both(COMMA, "cmd"); check(where + ": Cmd+Comma again puts the sidebar back", s == [[False, b], [False, a]], s)
def ctrl_swap():
    put(DMG); world(); check("the default is Cmd+Comma", chord(item()) == (",", 0), chord(item()))
    # 1. Settings on Ctrl+Comma and Cmd+Comma on another action.
    panel(); record("^⌘,$", COMMA, "ctrl", "^⌃,$"); search("Show or hide the task sidebar"); snap("sidebar-row"); record("^⌘B$", COMMA, "cmd", "^⌘,$"); save("saved-swap"); leave_panel()
    check("the item is there with no key", bool(item()) and not item()["char"], item()); menu_photo("menu-without-key"); swapped("composer")
    s = both(11, "cmd"); check("the old Cmd+B does nothing", len(s) == 1, s)
    t = terminal(); pointer("click", wait(lambda: find("AXTextArea", "Terminal input"), 20, "terminal input")); r = got(COMMA, "cmd"); check("terminal: Cmd+Comma does not open Settings", all(not x[0] for x in r["changes"]), r); r = got(COMMA, "ctrl"); check("terminal: Ctrl+Comma does not open Settings (the terminal keeps it)", all(not x[0] for x in r["changes"]), r); snap("terminal-swap")
    n = click_item("menu-click-swap"); check("a click on the item without a key opens Settings", settings_open(), n); close_settings(); f = visible(); check("then the focus is in the terminal", "Terminal input" in (f["focus"] or []), f)
    quit_(); r = early("early-swap"); check("after a restart the item has no key", r["menu item at the press"] is not None and not r["menu item at the press"][0] and bool(item()) and not item()["char"], r); check("an early Cmd+Comma does not open Settings", not r["Settings open"], r); snap("restart-swap")
    go(0); swapped("after a restart")
def ctrl_reset():
    panel("Show or hide the task sidebar"); must("AXButton", "^Reset$"); search("Open application settings"); snap("before-reset"); must("AXButton", "^Reset$"); time.sleep(.5); check("Reset shows Cmd+Comma", bool(find("AXButton", "^⌘,$"))); save("saved-reset"); leave_panel()
    check("Reset puts Cmd+Comma back on the item", chord(item()) == (",", 0), chord(item())); menu_photo("menu-reset"); pointer("click", box()); s = shoot(); check("after Reset Cmd+Comma opens Settings one time", s == [False, True], s); close_settings(); s = both(COMMA, "ctrl"); check("after Reset Ctrl+Comma does nothing", len(s) == 1, s); a = sidebar(tree()); s = both(11, "cmd"); check("after Reset Cmd+B changes the sidebar", len(s) == 2 and s[1][1] != a and not s[1][0], s); both(11, "cmd")
def ctrl_shift_s():
    # 2. Settings on Cmd+Shift+S.
    panel(); record("^⌘,$", 1, "cmd,shift", "^⌘⇧S$|^⇧⌘S$"); save("saved-cmd-shift-s"); leave_panel(); check("the item shows Cmd+Shift+S", chord(item()) == ("S", 1), chord(item())); menu_photo("menu-cmd-shift-s")
    pointer("click", box()); s = shoot(1, "cmd,shift"); snap("composer-cmd-shift-s"); check("composer: Cmd+Shift+S opens Settings one time", s == [False, True], s); close_settings(); s = shoot(); check("composer: Cmd+Comma does nothing", s == [False], s)
    go(-1); pointer("click", wait(lambda: find("AXTextArea", "Terminal input"), 20, "terminal input")); s = shoot(1, "cmd,shift"); check("terminal: Cmd+Shift+S opens Settings one time", s == [False, True], s); close_settings()
    panel(); must("AXButton", "^Reset$"); time.sleep(.5); save("saved-reset-2"); leave_panel(); check("Reset goes from Cmd+Shift+S to Cmd+Comma", chord(item()) == (",", 0), chord(item())); s = shoot(1, "cmd,shift"); check("after Reset Cmd+Shift+S does nothing", s == [False], s); s = shoot(); check("terminal: after Reset Cmd+Comma opens Settings one time", s == [False, True], s); close_settings()
def ctrl_menu():
    # 3. The menu item, by pointer, and the focus after the panel closes.
    for where, i, want in (("terminal", -1, "Terminal input"), ("composer", 0, "Message")):
        go(i); pointer("click", wait(lambda: find("AXTextArea", want), 20, want)); f0 = focused()
        for how in ("Escape", "Close button"):
            click_item("menu-click-%s-%s" % (where, how)); o = settings_open(); (key(ESC) if how == "Escape" else pointer("click", wait(lambda: find("AXButton", "^Close$"), 10, "Close button"))); time.sleep(1.5); f = visible(); snap("closed-%s-%s" % (where, how)); check("%s, %s: the item opens Settings and the focus comes back" % (where, how), o and not settings_open() and want in (f["focus"] or []), {"before": f0, "opened": o, "after": f})
    go(-1); pointer("click", wait(lambda: find("AXTextArea", "Terminal input"), 20, "terminal input")); info("terminal: the default Cmd+B of the sidebar", got(11, "cmd"))
    quit_(); start("restored"); s = shoot(); check("no click after the start: Cmd+Comma opens Settings one time", s == [False, True], s); close_settings(); alive("ctrl")
def menu():
    """Only the menu part, for a run that has the other parts already."""
    put(DMG); world(); terminal(); ctrl_menu(); quit_()
def ctrl_film():
    # A film of the swap. It is evidence only; the checks above are the gate.
    try:
        go(0); panel(); record("^⌘,$", COMMA, "ctrl", "^⌃,$"); search("Show or hide the task sidebar"); record("^⌘B$", COMMA, "cmd", "^⌘,$"); save("film-saved"); leave_panel()
        v = sp.Popen(["screencapture", "-v", "-V", "35", O + "/film.mov"], stdin=sp.DEVNULL); time.sleep(4); menu_photo("film-menu"); swapped("film"); v.wait(60)
    except Exception as e: info("film", str(e))
    quit_()

def ctrl():
    for f in (ctrl_swap, ctrl_reset, ctrl_shift_s, ctrl_menu, ctrl_film):
        log("=====", f.__name__)
        try: f()
        except Exception as e:
            traceback.print_exc(); check(f.__name__ + " finished", False, str(e)); snap("error-" + f.__name__); sweep(); start("after an error"); panel(); must("AXButton", "^Restore defaults$"); time.sleep(.5); save("defaults-after-error"); leave_panel()


os.makedirs(O, exist_ok=True)
try: {"before": before, "after": after, "ctrl": ctrl, "menu": menu}[CASE]()
except Exception as e:
    traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:4000])
time.sleep(4); c = crashes(); check("no crash report of Halv", not c, c); sweep()
if os.path.exists(H + "/claude-fixture.log"): shutil.copy(H + "/claude-fixture.log", O)
if os.path.exists(H + "/.qa/agy.log"): shutil.copy(H + "/.qa/agy.log", O)
json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
print("\nSUMMARY", CASE); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
print("RESULT %s: %d pass, %d fail" % (CASE, sum(r["ok"] is True for r in results), len(bad))); sys.exit(1 if bad else 0)
