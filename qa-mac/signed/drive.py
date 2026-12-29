#!/usr/bin/env python3
"""drive.py <case> <out> <new app> <old dmg>: final QA of 1.13.0 on macOS. The new app is the release build of the tested commit with an ad hoc
signature, the old one is the published 1.12.1 package. Based on the QA of the signed 1.12.1 package.
The app is not changed. Input is real pointer and key events, output is the accessibility tree, the screen and a
read of the SQLite file. The profile is seeded only while the app is closed. Cases: fresh, upgrade, carry, queue, retry, tabs, notify."""
import base64, glob, json, os, re, shutil, sqlite3, subprocess as sp, sys, time, traceback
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
    if dmg.endswith(".app"):
        there = os.path.exists(APP); shutil.rmtree(APP, ignore_errors=True); c, out = cmd("ditto", dmg, APP, t=180); assert c == 0, out
        v = cmd("/usr/libexec/PlistBuddy", "-c", "Print :CFBundleShortVersionString", APP + "/Contents/Info.plist")[1]
        info("installed " + label, {"version": v, "copied by": "ditto", "replaced an installed app": there, "sha256": cmd("shasum", "-a", "256", APP + "/Contents/MacOS/halv")[1]}); return v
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
def quit_(keep=False):
    front(); key(KQ, "cmd"); end = time.time() + 25
    while time.time() < end and pid():
        time.sleep(1)
        if pid() and time.time() > end - 20: qax("press", pid() or 0, "AXButton", "^(Quit|Quit Halv|Quit anyway)$")
    ok = not pid(); check("Command-Q ends the app", ok); 
    if not ok: snap("still-running")
    if not keep: sweep()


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
def settings_key(v, dmg):
    """Cmd+comma as the first key after a start, then after a click in the window. Not a gate."""
    install(dmg, v); profile(); start(); onboard(); open_item("Text conversation"); send(F); wait(lambda: db("select 1 from messages where role='assistant'"), 60, "answer"); time.sleep(3); quit_()
    start("start for Cmd+comma"); wait(box, 60, "composer"); time.sleep(4); got = {}
    for how in ("first key after the start", "after a click in the composer"):
        if "click" in how: pointer("click", box())
        front(); key(COMMA, "cmd"); time.sleep(2); got[how] = settings_open(); snap("%s-%s" % (v, how))
        if got[how]: key(ESC); time.sleep(1.5)
    info("Cmd+comma opens Settings in " + v, got); quit_()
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


def drain(cid, name, old, st):
    """The next Send of the user: every waiting message reaches the CLI once and in order."""
    q, d = st["queue"], st["draft"]; i = 1 if q and q[0] == F else 0
    if d: want = q[:i] + [d] + q[i:]; send()
    else: want = q[:i] + [A] + q[i:]; send(A)
    try: wait(lambda: len(prompts(old)) >= len(want) and not state(cid)["queue"] and not ui()["running"], 90, "empty queue")
    except AssertionError as e: log(e)
    time.sleep(5); snap(name + "-drained"); end = state(cid)
    check(name + ": the next Send reaches the CLI once each and in order", prompts(old) == want, {"got": prompts(old), "want": want})
    check(name + ": history holds each message once, the queue and the draft are empty", end == {"history": st["history"] + want, "queue": [], "draft": ""}, end)


# --- cases
def fresh():
    v = install(DMG, NEWV); check("the package is version " + NEWV, v == NEWV, v)
    profile(); asked = start(); check("the first launch opens", bool(pid()), {"prompt": asked, "path": dict(ps()).get(pid())}); snap("first-window")
    onboard(); snap("workspace"); open_item("Text conversation"); send(F); wait(lambda: F in prompts(), 60, "first prompt at the CLI")
    wait(lambda: db("select 1 from messages where role='assistant'"), 60, "answer"); time.sleep(3); t = snap("first-send"); check("the first Send gets its answer on the screen", "QA fixture answer #1" in text(t)); alive("first Send")
    p = pid(); open_item("^(New )?Terminal"); time.sleep(6); t = snap("terminal"); check("a terminal opens in a tab", bool(find("AXTextArea", "Terminal input", t)), titles(t))
    qax("text", "echo qa-$((40+2)) > ~/terminal-ran"); key(RETURN); time.sleep(3); f = H + "/terminal-ran"; check("the terminal runs a command", os.path.exists(f) and "qa-42" in open(f).read()); snap("terminal-ran")
    time.sleep(45); check("the same process still runs 45 s later", pid() == p, [p, pid()]); version_shown(NEWV)
    b = rows(); quit_(); start("second start"); time.sleep(6); snap("second-start"); check("a second start keeps the history", rows()["messages"] == b["messages"]); alive("second start"); quit_()
    settings_key(NEWV, DMG)


def upgrade():
    v = install(OLD, OLDV); check("the profile is made by " + OLDV, v == OLDV, v); profile(); start(); onboard(); open_item("Text conversation")
    send("QA2965-HELLO keep this history"); wait(lambda: db("select 1 from messages where role='assistant'"), 60, "answer"); time.sleep(3); snap("old-history")
    ctl(delay=12, fail=1); open_item("Text conversation"); send(F); wait(lambda: F in prompts(), 60, "FIRST at the CLI"); send(L); time.sleep(1); snap("old-tail-queued")
    wait(lambda: "fail #" in cli(), 60, "failure"); wait(lambda: not ui()["running"], 30, "idle composer"); time.sleep(3); log("composer after the failure", ui()); fill(R, clear=True); time.sleep(3); snap("old-held")
    u0 = ui(); r0 = rows(); info("old screen", u0); info("old rows", r0); check(OLDV + " leaves a held queue and a draft to carry over", bool(r0["held_queues"]) and u0["box"] == R and any(c[3] == R for c in r0["conversations"]))
    n0 = titles(); quit_(); r1 = rows(); old = cli_pids(); ctl(delay=None, fail=None); check("the quit of %s keeps the rows" % OLDV, r1 == r0)
    v = install(DMG, NEWV); check("the update replaces the installed app", v == NEWV, v); start("first start of " + NEWV); time.sleep(8); snap("new-opened"); r2 = rows(); u = ui()
    for k in r1: check("the update keeps %s" % k, r2[k] == r1[k], r2[k] if r2[k] == r1[k] else {"before": r1[k], "after": r2[k]})
    check("integrity_check", db("pragma integrity_check") == [("ok",)] and db("pragma foreign_key_check") == []); check("no automatic send after the update", prompts(old) == [], prompts(old))
    check(NEWV + " shows the same queue and draft", (u["queue"], u["box"]) == (u0["queue"], u0["box"]), {"old": u0, "new": u}); check(NEWV + " shows the project and the same tabs", "alpha" in text() and titles() == n0, {"old": n0, "new": titles()}); version_shown(NEWV)
    held = next((r for r in tabs() if F in "".join(names(r))), None); info("tab of the held queue", held and names(held))
    tab("QA2965-HELLO"); t = text(snap("new-history")); check(NEWV + " shows the old message and its answer", "QA2965-HELLO keep this history" in t and "QA fixture answer #1" in t)
    cid = r1["held_queues"][0][0]; tab("^QA2965-FIRST"); drain(cid, "Retry after the update", old, state(cid))
    b = rows(); quit_(); start("second start"); time.sleep(8); snap("new-second-start"); check("a second start changes nothing", rows() == b); alive("update"); ax_press_on_a_tab(); quit_()


def lives(p):
    try: os.kill(p, 0); return cmd("ps", "-o", "stat=", "-p", str(p))[1][:1] not in ("", "Z")
    except OSError: return False
def terminal_line(s):
    """A pointer click on the terminal, then the text and Return."""
    w = next(r for r in tree() if r["role"] == "AXWindow" and r["w"] > 300); front(); qax("click", w["x"] + w["w"] * .6, w["y"] + w["h"] * .5); time.sleep(.8); qax("text", s); time.sleep(.3); key(RETURN); time.sleep(2)
def read(f): return open(f).read().strip() if os.path.exists(f) else None
def agy(): return [int(l.split()[2]) for l in (read(H + "/.qa/agy.log") or "").splitlines() if " terminal " in l]
def supervisors(): return [(p, c) for p, c in ps() if "supervisor" in c]


def carry():
    """1.12.1 closes with a shell and a terminal agent open. Then the new app starts over it."""
    only = os.environ.get("CARRY_ONLY"); runs = [(how, b) for b in os.environ.get("CARRY_BUILDS", "new").split(",") for how in ("quit", "SIGKILL", "restart of the computer") if only in (None, how)]; assert runs, only
    for how, build in runs:
        log("=====", how, build); n = "open terminals, " + how + (", 1.12.1 again" if build == "old" else "")
        try: carry_one(how, n, *((OLD, OLDV) if build == "old" else (DMG, NEWV)))
        except Exception as e: traceback.print_exc(); check(n + ": finished", False, str(e)); snap("error"); log(text()[:2500])
        sweep()
def resume(m, k):
    """The saved terminal waits for a click. Without a conversation to resume, Halv says so and offers a fresh start."""
    n0 = len(agy()); t = text(); check(m + ": the stopped agent is a saved terminal with Resume", find("AXButton", "^Resume$") is not None, t[-400:]); must("AXButton", "^Resume$"); time.sleep(6); t = text(snap(k + "-agent-resume-pressed"))
    told = "cannot tell which Antigravity conversation" in t; info(m + ": after Resume", {"Halv says it cannot tell the conversation": told, "new agent processes": len(agy()) - n0})
    if told: check(m + ": Resume with no known conversation starts nothing", len(agy()) == n0, agy()); must("AXButton", "^Start fresh$"); time.sleep(6); snap(k + "-agent-fresh")
    check(m + ": one agent process starts", len(agy()) == n0 + 1, agy())
def typed_lines(): return [l.split(" typed ", 1)[1] for l in (read(H + "/.qa/agy.log") or "").splitlines() if " typed " in l]
def carry_one(how, n, target, version):
    v = install(OLD, OLDV); check(n + ": 1.12.1 makes the profile", v == OLDV, v); profile(); start(); onboard(); open_item("Text conversation"); send(F); wait(lambda: db("select 1 from messages where role='assistant'"), 60, "answer"); time.sleep(3); fill(R); wait(lambda: db("select 1 from conversations where draft=?", R), 30, "saved draft")
    open_item("^(New )?Terminal"); time.sleep(6); terminal_line("MARK=qa4062; echo $$ > ~/shell.pid"); sh = int(wait(lambda: read(H + "/shell.pid"), 15, "pid of the shell")); shell_tab = titles()[-1]
    open_item("Antigravity"); wait(agy, 60, "terminal agent"); time.sleep(4); snap("old-terminals"); ag = agy()[-1]; n0 = titles(); r0 = rows(); info(n + ": before the close", {"tabs": n0, "shell": sh, "agent": ag, "supervisor": supervisors()})
    if how == "SIGKILL": p = pid(); os.kill(p, 9); wait(lambda: not pid(), 10, "end of the process", .05)
    else: quit_(keep=True)
    if how == "restart of the computer": sweep(); [os.kill(p, 9) for p in (sh, ag) if lives(p)]; time.sleep(1)
    kept = {"shell": lives(sh), "agent": lives(ag)}; info(n + ": after the close", {**kept, "supervisor": supervisors()})
    v = install(target, version); check(n + ": the installed app is replaced", v == version, v)
    for k in ("first", "second"):
        m = "%s, %s start" % (n, k); start(k + " start"); time.sleep(10); t = snap(k + "-start"); check(m + ": the same tabs", titles(t) == n0, {"before": n0, "after": titles(t)}); check(m + ": project, history and draft are the same", rows() == r0, rows())
        tab("^" + re.escape(shell_tab) + "$"); f = "%s/%s.txt" % (H, k); time.sleep(3); terminal_line("echo ${MARK:-new-shell}:$$ > ~/%s.txt" % k); r = read(f); snap(k + "-shell"); check(m + ": the shell takes a command", bool(r), r)
        if kept["shell"]: check(m + ": it is the same shell, with its variable", r == "qa4062:%d" % sh, [r, sh])
        tab("Antigravity"); time.sleep(3); snap(k + "-agent")
        if not kept["agent"]: resume(m, k)
        last = agy()[-1]
        if kept["agent"]: check(m + ": it is the same agent process", last == ag and lives(ag), [ag, agy()])
        else: check(m + ": the terminal agent runs again", lives(last), agy())
        w = "QA-LINE-" + k; terminal_line(w); time.sleep(1); snap(k + "-agent-typed"); check(m + ": the terminal agent takes a typed line, once", typed_lines().count("%d %s" % (last, w)) == 1, typed_lines())
        alive(m)
        if k == "first": quit_(keep=True); kept = {"shell": kept["shell"] and lives(sh), "agent": lives(agy()[-1])}; ag = agy()[-1]; info(m + ": after the quit", kept)
    version_shown(version); check(n + ": integrity_check", db("pragma integrity_check") == [("ok",)] and db("pragma foreign_key_check") == []); quit_()


def queue():
    """Two messages wait while the first one runs. The app closes, opens again, and the next Send takes them all."""
    N = "QA2965-NEXT"; install(DMG, NEWV)
    for how in ("quit", "SIGKILL"):
        n = "ordinary queue, " + how; log("=====", n)
        try:
            profile(); start(); onboard(); open_item("Text conversation"); ctl(hold=300); send(F); wait(lambda: F in prompts(), 60, "FIRST at the CLI"); time.sleep(2); send(N); time.sleep(3); send(L); time.sleep(3); snap(how + "-queued"); u = ui()
            cid = db("select conversation_id from messages where content=?", F)[0][0]; check(n + ": two messages wait", u["queue"] == [N, L] == state(cid)["queue"], {"ui": u, "disk": state(cid)}); old = cli_pids()
            kill9() if how == "SIGKILL" else quit_(); ctl(hold=None); start("again"); wait(box, 60, "composer"); time.sleep(12); snap(how + "-reopened"); st, u = state(cid), ui()
            check(n + ": the queue is back once each and in order", st["queue"] == [N, L] == u["queue"] and st["history"] == [F], {"disk": st, "ui": u}); check(n + ": nothing goes out by itself", prompts(old) == [] and not u["running"], prompts(old))
            send(A); want = [N, L, A]
            try: wait(lambda: len(prompts(old)) >= 3 and not state(cid)["queue"] and not ui()["running"], 90, "empty queue")
            except AssertionError as e: log(e)
            time.sleep(8); snap(how + "-drained"); st = state(cid); check(n + ": the next Send takes them to the CLI once each and in order", prompts(old) == want, prompts(old)); check(n + ": the history has each one once", st == {"history": [F] + want, "queue": [], "draft": ""}, st); alive(n); quit_()
        except Exception as e: traceback.print_exc(); check(n + ": finished", False, str(e)); snap("error"); sweep()



def retry():
    install(DMG, NEWV); profile(); start(); onboard(); open_item("Text conversation"); fill(R); wait(lambda: db("select 1 from conversations where draft=?", R), 30, "saved draft"); time.sleep(2); snap("template"); quit_()
    cid = db("select id from conversations where draft=?", R)[0][0]; info("template rows", rows()); shutil.rmtree(T + "/tpl", ignore_errors=True); shutil.copytree(H, T + "/tpl", symlinks=True, ignore=lambda d, n: [x for x in n if x.endswith((".sock", ".lock"))])
    def seed(**c):
        sweep(); shutil.rmtree(H, ignore_errors=True); shutil.copytree(T + "/tpl", H, symlinks=True); s = sqlite3.connect(DB); s.execute("delete from held_queues")
        s.execute("insert into held_queues(conversation_id,queue) values(?,?)", (cid, json.dumps([dict(conversationId=cid, id="00000000-0000-4000-8000-%012d" % i, origin="user", text=x, **({"failedFirstSend": True} if i == 0 else {})) for i, x in enumerate((F, L))]))); s.commit(); s.close(); ctl(**c)
    def moment(name, controls, act):
        try:
            log("=====", name); seed(**controls); start(name); wait(box, 60, "composer"); time.sleep(4); u = ui(); snap(name + "-held")
            check(name + ": the queue is held on open, nothing is sent", u["queue"] == [F, L] and u["box"] == R and u["held"] and prompts() == [], {"ui": u, "prompts": prompts()})
            pointer("click", box()); act(); st = state(cid); info(name + ": state after SIGKILL", {**st, "prompts": prompts()}); old = cli_pids(); ctl(startup=None, delay=None, hold=None)
            start(name + " again"); wait(box, 60, "composer"); time.sleep(9); s2, u = state(cid), ui(); snap(name + "-reopened"); seq = s2["history"] + s2["queue"]; every = seq + ([s2["draft"]] if s2["draft"] else [])
            check(name + ": FIRST, RETRY and TAIL are there once each and in order", sorted(every) == sorted((F, R, L)) and [x for x in (F, R, L) if x in seq] == seq, s2)
            check(name + ": the screen shows the same queue and draft", u["queue"] == s2["queue"] and (u["box"] or "") == s2["draft"], u)
            check(name + ": nothing is sent by itself", prompts(old) == [] and not u["running"] and s2["history"] == st["history"], {"prompts": prompts(old), "history before": st["history"]})
            check(name + ": integrity_check", db("pragma integrity_check") == [("ok",)]); drain(cid, name, old, s2); alive(name); quit_()
        except Exception as e: traceback.print_exc(); check(name + ": finished", False, str(e)); snap(name + "-error"); sweep()
    def starting(): key(RETURN); wait(lambda: "startup delay" in cli(), 40, "start of the CLI"); time.sleep(4); snap("cli-starting"); kill9()
    def accepted(): key(RETURN); wait(lambda: "holding" in cli(), 40, "FIRST at the CLI"); time.sleep(2); snap("first-accepted"); kill9()
    def after(ms):
        def act():
            p = pid(); front(); k = sp.Popen([BIN + "/qax", "key", "36"]); time.sleep(ms / 1000); os.kill(p, 9); k.wait(); log("SIGKILL %d ms after the start of Return" % ms); wait(lambda: not pid(), 10, "end", .05); sweep()
        return act
    moment("kill while the CLI starts", dict(startup=120), starting); moment("kill after the CLI has FIRST", dict(hold=120), accepted)
    for ms in (60, 110, 160, 230, 320, 450, 700): moment("kill %d ms after Return" % ms, dict(startup=120), after(ms))


def tabs_case():
    AG = "Antigravity"; N = lambda *n: ["Antigravity %d" % i for i in n]; install(DMG, NEWV)
    def named(label, want): time.sleep(1.5); got = titles(snap(label)); check(label + ": tab names", got == want, {"got": got, "want": want}); check(label + ": no name twice", len(set(got)) == len(got), got)
    def restart(label, want): quit_(); start(label); wait(tabs, 40, "tabs"); time.sleep(4); named(label, want)
    def rename(to):
        pointer("dbl", tabs()[0]); time.sleep(.8); snap("rename-field"); key(KA, "cmd"); qax("text", to); time.sleep(.5); snap("rename-typed"); key(RETURN); time.sleep(1.5)
    def close(title):
        r = next(r for r in tabs() if title in names(r)); pointer("move", r); snap("close-hover"); pointer("click", r, 15); time.sleep(1.5); snap("close-clicked"); press("AXButton", "^(Close tab|Close|Stop and close|Close anyway|End session|Stop agent)$", 2); wait(lambda: title not in titles(), 15, "closed tab")
    def begin(): profile(); start(); onboard(); open_item(AG); wait(tabs, 40, "first tab"); time.sleep(3)
    def reuse(): begin(); named("one", N(1)); open_item(AG); named("two", N(1, 2)); close("Antigravity 1"); named("closed-first", N(2)); open_item(AG); named("new-after-close", N(2, 1)); restart("restarted", N(2, 1)); open_item(AG); named("new-after-restart", N(2, 1, 3))
    def renamed(): begin(); rename("Antigravity 2"); named("renamed", N(2)); open_item(AG); named("renamed-new", N(2, 3)); restart("renamed-restarted", N(2, 3)); open_item(AG); named("renamed-restarted-new", N(2, 3, 4))
    def alone(): begin(); rename("Antigravity 2"); named("alone-renamed", N(2)); restart("alone-restarted", N(2)); open_item(AG); named("alone-restarted-new", N(2, 3))
    for f in (reuse, renamed, alone):
        log("=====", f.__name__)
        try: f(); alive(f.__name__)
        except Exception as e: traceback.print_exc(); check(f.__name__ + ": finished", False, str(e)); snap(f.__name__ + "-error")
        sweep()


def banner_click(nc, sh):
    """Two terminal agents. The one in the hidden tab asks for an approval while Finder is in front. A pointer click on its banner opens its tab."""
    on = lambda t=None: next((names(r)[0] for r in tabs(t) if r["value"] == "1"), None); front(); two = []
    for i in (1, 2): n = titles(); open_item("Antigravity"); wait(lambda: len(agy()) == i, 60, "terminal agent"); time.sleep(4); two.append(next(x for x in titles() if x not in n))
    def say(n, seq):
        f = "%s/.qa/pane-%d.cmd" % (H, agy()[n]); open(f + ".tmp", "w").write("\033]7501;state=%s:app=antigravity%s\007" % seq); os.rename(f + ".tmp", f); time.sleep(1.5)
    for n in (0, 1):
        tab("^%s$" % re.escape(two[1 - n])); before = on(); say(n, ("working", "")); cmd("open", "-a", "Finder"); time.sleep(2); word = "QA question %d" % (n + 1)
        say(n, ("blocked", ":kind=permission:msg=" + base64.b64encode(word.encode()).decode())); end = time.time() + 20; t = ""
        while time.time() < end and word not in t: time.sleep(.5); t = nc()
        k = "banner-%d" % (n + 1); open("%s/%s.nc.jsonl" % (O, k), "w").write(t); snap(k); away = qax("who")[1]
        if not check("terminal banner %d is on the screen while another app is in front" % (n + 1), word in t and not away.startswith(str(pid())), away): continue
        r = sh('find_text contains "%s"' % word); x, y = r.stdout.split()[:2]; log("banner at", r.stdout.strip()[:200]); cmd(BIN + "/mouse", "click", x, y); time.sleep(4); t = snap(k + "-clicked")
        check("a click on terminal banner %d brings Halv forward on its tab" % (n + 1), on(t) == two[n] and before == two[1 - n] and qax("who")[1].startswith(str(pid())), {"tab before": before, "tab after": on(t), "want": two[n], "front app": qax("who")[1]})


def notify():
    env = {**os.environ, "O": O, "M": BIN + "/mouse", "X": BIN + "/ax", "R": BIN + "/ocr"}
    sh = lambda s, t=150: sp.run(["bash", "-c", '. "%s/lib.sh"; %s' % (Q, s)], env=env, text=True, capture_output=True, timeout=t)
    r = sh("start_notification_center"); log(r.stdout, r.stderr); info("Notification Center runs", r.returncode == 0)
    nc = lambda: "\n".join(cmd(BIN + "/ax", "nc", t=10)[1].splitlines()); install(DMG, NEWV); profile(); start(); onboard(); open_item("Text conversation"); since = time.strftime("%Y-%m-%d %H:%M:%S")
    def one(label, token):
        ctl(delay=8); send(token); wait(lambda: token in prompts(), 60, "prompt at the CLI"); sp.run(["open", "-a", "Finder"]); seen, asked, end = None, False, time.time() + 25
        while time.time() < end and not seen:
            t = nc()
            if "may include" in t or "” Notifications" in t: asked = True; snap(label + "-prompt"); r = sh('allow_notifications "Halv"; echo "$WHY"'); log(r.stdout, r.stderr); time.sleep(1); t = nc(); end = max(end, time.time() + 6)
            if "Halv finished" in t: seen = True; open("%s/%s.nc.jsonl" % (O, label), "w").write(t)
        snap(label); logs = [open(f).read()[-1500:] for f in glob.glob(H + "/Library/Logs/**/notifications.log", recursive=True)]
        info("notification %s" % label, {"front app": qax("who")[1], "macOS asked for the permission": asked, "banner on the screen": bool(seen), "answered in the app": len(db("select 1 from messages where role='assistant'")), "notifications.log": logs}); return seen
    one("first", F); time.sleep(65); one("second", L)
    banner_click(nc, sh)
    info("Settings opened with", open_settings()); snap("settings"); hit = None
    for rx in (None, "^Preferences", "^System", "^General", "^Notifications", "^Agent"):
        if rx: press("AXButton", rx, 2)
        if press("AXButton", "Send test notification", 2): hit = rx or "first page"; break
    if hit: sp.run(["open", "-a", "Finder"]); time.sleep(1); ok = False; end = time.time() + 15
    while hit and time.time() < end and not ok: ok = "Halv test notification" in nc()
    snap("settings-test"); info("Send test notification", {"button found on": hit, "banner on the screen": bool(hit and ok)})
    c, out = cmd("log", "show", "--start", since, "--style", "compact", "--predicate", '(process == "usernoted" OR process == "NotificationCenter" OR process == "halv") AND (eventMessage CONTAINS "ai.halv.app" OR eventMessage CONTAINS[c] "mix modern")', t=120); open(O + "/usernoted.log", "w").write(out)
    info("macOS log lines that refuse", [l[:300] for l in out.splitlines() if re.search(r"mix modern|denied|not allowed|reject|refus", l, re.I)][:12]); alive("notifications")


os.makedirs(O, exist_ok=True)
try: {"fresh": fresh, "upgrade": upgrade, "carry": carry, "queue": queue, "retry": retry, "tabs": tabs_case, "notify": notify}[CASE]()
except Exception as e:
    traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:4000])
time.sleep(4); c = crashes(); check("no crash report of Halv", not c, c); sweep()
if os.path.exists(H + "/claude-fixture.log"): shutil.copy(H + "/claude-fixture.log", O)
if os.path.exists(H + "/.qa/agy.log"): shutil.copy(H + "/.qa/agy.log", O)
json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
print("\nSUMMARY", CASE); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
print("RESULT %s: %d pass, %d fail" % (CASE, sum(r["ok"] is True for r in results), len(bad))); sys.exit(1 if bad else 0)
