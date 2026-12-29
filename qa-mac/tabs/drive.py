#!/usr/bin/env python3
"""drive.py <case> <out> <app> <unused>: the accessibility press on a workspace tab. Based on qa-signed/drive.py of qa/v1.12.1-signed.

The app is not changed. Input is real pointer and key events, output is the accessibility tree, the screen and a
read of the SQLite file. The profile is seeded only while the app is closed. Cases: fresh, upgrade, retry, tabs, notify."""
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
    c, out = cmd("shasum", "-a", "256", DMG); info("sha256", out)
    for n, a, need in (("DMG: codesign", ["codesign", "--verify", "--strict", "--verbose=2", DMG], None), ("DMG: stapled ticket", ["xcrun", "stapler", "validate", DMG], None),
                       ("DMG: Gatekeeper", ["spctl", "-a", "-vv", "-t", "open", "--context", "context:primary-signature", DMG], "source=Notarized Developer ID")):
        c, out = cmd(*a, t=180); check(n, c == 0 and (not need or need in out), out)
    v = install(DMG, NEWV); check("the package is version " + NEWV, v == NEWV, v)
    for n, a, need in (("app: codesign", ["codesign", "--verify", "--deep", "--strict", "--verbose=2", APP], None), ("app: Gatekeeper", ["spctl", "-a", "-vv", "-t", "exec", APP], "source=Notarized Developer ID"), ("app: stapled ticket", ["xcrun", "stapler", "validate", APP], None)):
        c, out = cmd(*a, t=180); check(n, c == 0 and (not need or need in out), out)
    out = cmd("codesign", "-dvv", APP)[1]; check("app: team 5M27ARB5C9", "TeamIdentifier=5M27ARB5C9" in out, out)
    profile(); asked = start(); check("the first launch opens after the Gatekeeper prompt", bool(pid()), {"prompt": asked, "path": dict(ps()).get(pid())}); snap("first-window")
    onboard(); snap("workspace"); open_item("Text conversation"); send(F); wait(lambda: F in prompts(), 60, "first prompt at the CLI")
    wait(lambda: db("select 1 from messages where role='assistant'"), 60, "answer"); time.sleep(3); t = snap("first-send"); check("the first Send gets its answer on the screen", "QA fixture answer #1" in text(t)); alive("first Send")
    p = pid(); open_item("^(New )?Terminal"); time.sleep(6); t = snap("terminal"); check("a terminal opens in a tab", bool(find("AXTextArea", "Terminal input", t)), titles(t))
    qax("text", "echo qa-$((40+2)) > ~/terminal-ran"); key(RETURN); time.sleep(3); f = H + "/terminal-ran"; check("the terminal runs a command", os.path.exists(f) and "qa-42" in open(f).read()); snap("terminal-ran")
    time.sleep(45); check("the same process still runs 45 s later", pid() == p, [p, pid()]); version_shown(NEWV)
    b = rows(); quit_(); start("second start"); time.sleep(6); snap("second-start"); check("a second start keeps the history", rows()["messages"] == b["messages"]); alive("second start"); quit_()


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
    info("Settings opened with", open_settings()); snap("settings"); hit = None
    for rx in (None, "^Preferences", "^System", "^General", "^Notifications", "^Agent"):
        if rx: press("AXButton", rx, 2)
        if press("AXButton", "Send test notification", 2): hit = rx or "first page"; break
    if hit: sp.run(["open", "-a", "Finder"]); time.sleep(1); ok = False; end = time.time() + 15
    while hit and time.time() < end and not ok: ok = "Halv test notification" in nc()
    snap("settings-test"); info("Send test notification", {"button found on": hit, "banner on the screen": bool(hit and ok)})
    c, out = cmd("log", "show", "--start", since, "--style", "compact", "--predicate", '(process == "usernoted" OR process == "NotificationCenter" OR process == "halv") AND (eventMessage CONTAINS "ai.halv.app" OR eventMessage CONTAINS[c] "mix modern")', t=120); open(O + "/usernoted.log", "w").write(out)
    info("macOS log lines that refuse", [l[:300] for l in out.splitlines() if re.search(r"mix modern|denied|not allowed|reject|refus", l, re.I)][:12]); alive("notifications")


# --- the accessibility press on a tab
def put(app):
    shutil.rmtree(APP, ignore_errors=True); c, out = cmd("ditto", app, APP, t=180); assert c == 0, out
    cmd("xattr", "-dr", "com.apple.quarantine", APP)
    info("app", {"version": cmd("/usr/libexec/PlistBuddy", "-c", "Print :CFBundleShortVersionString", APP + "/Contents/Info.plist")[1], "sha256": cmd("shasum", "-a", "256", APP + "/Contents/MacOS/halv")[1], "macOS": cmd("sw_vers", "-productVersion")[1]})
def strip(t=None): return [((r["title"] or r["desc"]), r["role"], r["value"]) for r in tabs(t)]
def on(t=None): return next((n for n, _, v in strip(t) if v == "1"), None)
def closers(t=None): return [names(r)[0] for r in (tree() if t is None else t) if r["role"] == "AXButton" and any(x.startswith("Close tab ") for x in names(r))]
def convs(): return db("select id,title,archived_at from conversations order by id")
def axpress(title):
    """One AXPress on the element of the tab, with the state on both sides."""
    before = strip(); assert on() != title, "the tab is already selected"
    c, out = qax("press", pid(), "AXRadioButton", "^" + re.escape(title) + "$"); time.sleep(3); t = snap("axpress-" + title)
    return {"action": out, "before": before, "after": strip(t), "selected": on(t)}
def terminal():
    n = titles(); open_item("^(New )?Terminal"); wait(lambda: len(titles()) > len(n), 20, "terminal tab"); time.sleep(4); return next(x for x in titles() if x not in n)
def setup():
    profile(); start(); onboard(); open_item("Text conversation"); send(F); wait(lambda: db("select 1 from messages where role='assistant'"), 90, "answer"); time.sleep(3)
    conv = titles()[0]; term = terminal(); snap("two-tabs"); info("tabs", strip()); info("close buttons in the accessibility tree", closers()); return conv, term
def reopen(label, want):
    front(); key(17, "cmd,shift"); time.sleep(4); t = snap(label); got = titles(t); return {"tabs": got, "back": want in got}
def before():
    put(DMG); conv, term = setup(); m0 = rows()["messages"]; r = axpress(conv); gone = conv not in [x[0] for x in r["after"]]
    check("control: AXPress on the conversation tab closes it", gone, r); info("conversations after the press", convs()); check("the messages of the closed conversation are still on disk", rows()["messages"] == m0, len(m0))
    info("Shift+Command+T after the press", reopen("reopened-conversation", conv)); t = snap("sidebar"); info("rows with the conversation name", [(x["role"], names(x)) for x in t if any(conv in n for n in names(x))][:12])
    if on() == term: tab("^" + re.escape(conv))
    r = axpress(term); check("control: AXPress on the terminal tab closes it", term not in [x[0] for x in r["after"]], r); info("Shift+Command+T after the press on the terminal", reopen("reopened-terminal", term)); alive("control")
def after():
    put(DMG); conv, term = setup(); c0 = convs(); m0 = rows()["messages"]
    for n in (conv, term, conv, term):
        r = axpress(n); check("AXPress opens the tab: " + n, r["selected"] == n and [x[0] for x in r["after"]] == [x[0] for x in r["before"]], r)
    check("no conversation changes", convs() == c0 and rows()["messages"] == m0, convs())
    check("each tab has a close button with its own name", sorted(closers()) == sorted("Close tab " + n for n in titles()), closers())
    must("AXButton", "^Close tab " + re.escape(term) + "$"); time.sleep(2); snap("close-by-ax"); check("AXPress on the close button closes the terminal tab", titles() == [conv], titles())
    term = terminal(); must("AXButton", "^Close tab " + re.escape(conv) + "$"); time.sleep(2); snap("close-conversation-by-ax"); check("AXPress on the close button closes the conversation tab", conv not in titles(), titles())
    r = reopen("reopened", conv); check("Shift+Command+T opens the conversation tab again", r["back"], r); check("its messages are still there", rows()["messages"] == m0)
    tab("^" + re.escape(term)); check("a pointer click opens a tab", on() == term, strip()); tab("^" + re.escape(conv)); check("a pointer click opens the other tab", on() == conv, strip())
    r = next(x for x in tabs() if term in names(x)); pointer("move", r); snap("pointer-hover"); pointer("click", r, 15); time.sleep(2); snap("pointer-close"); check("a pointer click on the close button closes the tab", term not in titles(), titles())
    term = terminal(); front(); key(13, "cmd"); time.sleep(2.5); snap("command-w"); check("Command-W closes the tab", titles() == [conv], titles())
    term = terminal(); r = next(x for x in tabs() if term in names(x)); pointer("dbl", r, .3); time.sleep(.8); snap("rename-field"); key(KA, "cmd"); qax("text", "dev server"); key(RETURN); time.sleep(1.5); snap("renamed"); check("a double click renames the tab", "dev server" in titles(), titles())
    r = next(x for x in tabs() if "dev server" in names(x)); pointer("mid", r, .3); time.sleep(2); snap("middle-button"); check("the middle button closes the tab", titles() == [conv], titles()); alive("fix")


# --- a drag of a tab in the real app (PR 429)
S, DRAFT = "qa-shell", "QA3036-DRAFT keep me"
def order(t=None): return [(r["title"] or r["desc"]) for r in sorted(tabs(t), key=lambda r: r["x"])]
def window(t=None): return next(([r["x"], r["y"], r["w"], r["h"]] for r in (tree() if t is None else t) if r["role"] == "AXWindow" and r["w"] > 300), None)
def rect(title): return wait(lambda: next((r for r in tabs() if title in names(r)), None), 15, "tab " + title)
def spot(title, dx): r = rect(title); return r["x"] + r["w"] * dx, r["y"] + r["h"] / 2
def close_spot(title):
    r = next((r for r in tree() if r["role"] == "AXButton" and "Close tab " + title in names(r)), None)
    if r: return r["x"] + r["w"] / 2, r["y"] + r["h"] / 2
    r = rect(title); return r["x"] + r["w"] - 15, r["y"] + r["h"] / 2
def drag(label, a, b, esc=False):
    """Press, move and hold. The picture is taken while the button is down."""
    global shots
    front(); p = sp.Popen([BIN + "/qax", "drag", *("%.1f" % v for v in (*a, *b)), "3500"]); time.sleep(2.4); shots += 1
    cmd("screencapture", "-x", "%s/%02d-%s-held.png" % (O, shots, label)); held = p.poll() is None
    if esc: key(ESC)
    p.wait(); time.sleep(1.5); return held, snap(label + "-released")
def dragged(label, a, b, want, esc=False):
    o0, s0, w0, c0, m0 = order(), on(), window(), convs(), rows()["messages"]; held, t = drag(re.sub(r"\W+", "-", label), a, b, esc); got = order(t)
    check(label, got == want and held, {"before": o0, "after": got, "want": want, "picture while held": held})
    same = {"no tab closed": sorted(got) == sorted(o0), "selected tab": [s0, on(t)], "window": [w0, window(t)], "conversations and messages": convs() == c0 and rows()["messages"] == m0}
    check(label + ": nothing else changes", same["no tab closed"] and s0 == on(t) and w0 == window(t) and same["conversations and messages"], same)
def pick(title): tab("^" + re.escape(title) + "$"); assert on() == title, "tab %s is not selected: %s" % (title, strip())
def shell(n):
    """The shell writes its process id and a variable that only this session has."""
    pick(S); w = window(); front(); qax("click", w[0] + w[2] * .6, w[1] + w[3] * .5); time.sleep(.6); f = "%s/sh-%d" % (H, n)
    qax("text", ("QAV=keep42; echo QA-SCROLLBACK; " if n == 0 else "") + "echo $$ $QAV > ~/sh-%d" % n); key(RETURN); time.sleep(2); return open(f).read().strip() if os.path.exists(f) else None
def content(label, n, sh0):
    got = shell(n); snap(label + "-terminal"); check(label + ": the terminal is the same shell session", got == sh0 and got.endswith("keep42"), [sh0, got])
    pick(F); t = snap(label + "-first"); b = box(t); x = text(t); check(label + ": the first conversation keeps its messages and its draft", "QA fixture answer #1 to: " + F in x and L not in "\n".join(y for y in x.splitlines() if "answer" in y) and (b or {}).get("value") == DRAFT, (b or {}).get("value"))
    pick(L); t = snap(label + "-second"); x = text(t); check(label + ": the second conversation keeps its messages", "QA fixture answer #1 to: " + L in x and not (box(t) or {}).get("value", "").startswith("QA3036"), (box(t) or {}).get("value"))
def drags():
    conv, term = setup(); r = rect(term); pointer("dbl", r, .3); time.sleep(.8); key(KA, "cmd"); qax("text", S); key(RETURN); time.sleep(1.5)
    open_item("Text conversation"); send(L); wait(lambda: len(db("select 1 from messages where role='assistant'")) == 2, 90, "second answer"); time.sleep(3)
    check("three tabs to start", order() == [F, S, L], order()); pick(F); fill(DRAFT); time.sleep(2); sh0 = shell(0); check("the shell of the terminal answers", bool(sh0) and sh0.endswith("keep42"), sh0); snap("start")
    log("===== drag on the tab")
    dragged("conversation not selected, to the end", spot(F, .3), spot(L, .85), [S, L, F])
    dragged("terminal selected, to the end", spot(S, .3), spot(F, .85), [L, F, S])
    dragged("terminal selected, to the start", spot(S, .3), spot(L, .15), [S, L, F])
    pick(F); dragged("conversation selected, to the start", spot(F, .3), spot(S, .15), [F, S, L])
    dragged("terminal not selected, to the end", spot(S, .3), spot(L, .85), [F, L, S])
    content("after the drags", 1, sh0); o = order()
    x, y = spot(S, .3); dragged("terminal dropped below the strip stays", (x, y), (x - 60, y + 300), o)
    dragged("conversation drag cancelled with Escape", spot(F, .3), spot(S, .85), o, esc=True)
    log("===== drag that starts on the close button"); pick(F)
    x, y = close_spot(F); dragged("close button of the selected conversation, to another tab", (x, y), spot(S, .5), o)
    dragged("close button of the selected conversation, to its own tab", close_spot(F), spot(F, .3), o); dragged("close button of the selected conversation, below the strip", (x, y), (x, y + 300), o)
    x, y = close_spot(S); dragged("close button of the terminal not selected, to another tab", (x, y), spot(F, .5), o)
    dragged("close button of the terminal not selected, to its own tab", close_spot(S), spot(S, .3), o); dragged("close button of the terminal not selected, below the strip", (x, y), (x, y + 300), o)
    pick(S); dragged("close button of the selected terminal, to another tab", close_spot(S), spot(F, .5), o); dragged("close button of the conversation not selected, to another tab", close_spot(F), spot(S, .5), o)
    log("===== after all drags"); content("after all drags", 2, sh0); x, y = spot(S, .3); drag("small-move", (x, y), (x + 6, y)); check("a press that moves 6 px is a click and opens the tab", on() == S and order() == o, strip())
def drag_control(): put(DMG); drags(); alive("control")
def drag_fix():
    put(DMG); drags(); log("===== other actions, with three tabs")
    pick(F); must("AXButton", "^Close tab " + L + "$"); time.sleep(2); snap("ax-close-second"); check("AXPress on the close button closes only its own tab, not the selected one", order() == [F, S] and on() == F, strip())
    pick(S); pointer("dbl", rect(F), .3); time.sleep(.8); snap("conversation-rename"); key(KA, "cmd"); qax("text", "renamed chat"); key(RETURN); time.sleep(1.5); snap("conversation-renamed"); C = "renamed chat"
    check("a double click renames a conversation tab", order() == [C, S] and C in [c[1] for c in convs()], [order(), convs()])
    pointer("mid", rect(C), .3); time.sleep(2); snap("conversation-middle"); check("the middle button closes the conversation tab only", order() == [S], order()); r = reopen("conversation-back", C); check("Shift+Command+T opens it again", r["back"], r)
    pick(C); front(); key(13, "cmd"); time.sleep(2.5); snap("conversation-command-w"); check("Command-W closes the conversation tab only", order() == [S], order()); r = reopen("conversation-back-2", C); check("Shift+Command+T opens it again after Command-W", r["back"], r)
    o = order(); dragged("last drag before a restart", spot(o[0], .3), spot(o[1], .85), o[::-1]); want = order(); alive("fix"); quit_(); start("second start"); time.sleep(8); snap("second-start"); info("the order after a restart", {"before": want, "after": order(), "same": want == order()})


# --- second round: the start of a close button drag, rename, and the other actions on a conversation tab
def section(name, fn):
    log("===== " + name)
    try: fn()
    except Exception as e: traceback.print_exc(); check(name + ": finished", False, str(e)); snap("error")
def park(): w = window(); front(); qax("move", w[0] + w[2] * .6, w[1] + w[3] * .5); time.sleep(1)
def field(t=None): return next((r for r in (tree() if t is None else t) if "workspace-tab-rename" in r["cls"].split()), None)
def rename(title, new, label):
    """Types only when the rename field has the focus, so the composer never gets the text."""
    front(); qax("dbl", *spot(title, .3)); time.sleep(1); t = snap("rename-" + label); f = field(t); got = {"field": bool(f), "field has the focus": bool(f and f["focused"]), "selected": on(t), "composer focused": bool((box(t) or {}).get("focused"))}
    if got["field has the focus"]: key(KA, "cmd"); qax("text", new); key(RETURN); time.sleep(1.5); snap("renamed-" + label)
    got["tabs"] = order(); return new in got["tabs"], got
def extra():
    put(DMG); conv, term = setup(); pointer("dbl", rect(term), .3); time.sleep(.8); key(KA, "cmd"); qax("text", S); key(RETURN); time.sleep(1.5)
    open_item("Text conversation"); send(L); wait(lambda: len(db("select 1 from messages where role='assistant'")) == 2, 90, "second answer"); time.sleep(3); o = order(); check("three tabs to start", o == [F, S, L], o)
    def rest():
        for n, (x, other, sel) in enumerate(((F, L, S), (L, F, S), (S, F, L), (F, S, L)), 1):
            pick(sel); park(); dragged("%d close button of %s not selected, pointer from outside" % (n, x), close_spot(x), spot(other, .5), order())
        pick(S); park(); qax("move", *spot(F, .3)); time.sleep(1); dragged("5 close button of a conversation not selected, pointer already on the tab", close_spot(F), spot(L, .5), order())
    section("drag that starts on the close button of a tab that is not selected", rest)
    def after_drag():
        for n in (1, 2):
            pick(S); park(); drag("pre-%d" % n, close_spot(S), spot(F, .5)); a = order(); drag("probe-%d" % n, close_spot(F), spot(L, .85)); b = order(); info("drag from the close button right after a drag that ended on the same tab", {"before": a, "after": b, "moved": a != b, "closed": sorted(a) != sorted(b)})
        for n in (1, 2):
            pick(S); park(); drag("pre-click-%d" % n, close_spot(S), spot(F, .5)); qax("click", *close_spot(F)); time.sleep(2); t = snap("probe-click-%d" % n); info("click on the close button right after a drag that ended on the same tab", {"tabs": order(t), "closed": F not in order(t), "selected": on(t)})
            if F not in order(): reopen("probe-back-%d" % n, F)
        check("all three tabs are there after the probes", sorted(order()) == sorted([F, S, L]), order())
    section("the pointer after a drag", after_drag)
    def small():
        for sel, x in ((F, S), (S, L)):
            pick(sel); park(); o = order(); a, b = spot(x, .3); drag("small-move-" + x, (a, b), (a + 6, b)); check("a press that moves 6 px is a click and opens the tab: " + x, on() == x and order() == o, [o, strip()])
    section("small move", small)
    def names_():
        pick(S); park(); ok, g = rename(S, "shell two", "selected-terminal"); check("double click renames the selected terminal tab", ok, g)
        if ok: rename("shell two", S, "terminal-back")
        pick(L); park(); m = rows()["messages"]; ok, g = rename(L, "chat two", "selected-conversation"); check("double click renames the selected conversation tab", ok and "chat two" in [c[1] for c in convs()] and rows()["messages"] == m, g)
        if ok: rename("chat two", L, "conversation-back")
        for n in (1, 2, 3): pick(S); park(); ok, g = rename(F, "chat one", "conversation-not-selected-%d" % n); info("double click on a conversation tab that is not selected", dict(g, renamed=ok)); ok and rename("chat one", F, "restore-%d" % n)
        for n in (1, 2): pick(F); park(); ok, g = rename(S, "shell one", "terminal-not-selected-%d" % n); info("double click on a terminal tab that is not selected", dict(g, renamed=ok)); ok and rename("shell one", S, "restore-terminal-%d" % n)
    section("rename", names_)
    def close_():
        m = rows()["messages"]
        def gone(label, x, keep):
            time.sleep(2); t = snap(label); o1 = order(t); check(label + ": closes only its own tab", sorted(o1) == sorted(keep), o1); r = reopen(label + "-back", x); check(label + ": Shift+Command+T opens it again", r["back"] and sorted(r["tabs"]) == sorted([F, S, L]), r)
        pick(L); pointer("mid", rect(L), .3); gone("middle button on the selected conversation", L, [F, S])
        pick(S); pointer("mid", rect(F), .3); gone("middle button on a conversation not selected", F, [L, S])
        pick(F); front(); key(13, "cmd"); gone("Command-W on a conversation", F, [L, S])
        pick(L); park(); x, y = close_spot(L); front(); qax("click", x, y); gone("click on the close button of the selected conversation", L, [F, S])
        pick(S); park(); x, y = close_spot(F); front(); qax("click", x, y); gone("click on the close button of a conversation not selected", F, [L, S])
        check("the messages are the same", rows()["messages"] == m)
    section("close a conversation tab", close_)
    def again():
        o = order(); dragged("last drag before a restart", spot(o[0], .3), spot(o[2], .85), o[1:] + o[:1]); want = order(); alive("extra"); quit_(); start("second start"); time.sleep(8); snap("second-start"); info("the order after a restart", {"before": want, "after": order(), "same": want == order()})
    section("restart", again)


# --- close button after a drag (earlier QA) and rename after a double click (earlier QA)
def after_fixes():
    put(DMG); conv, term = setup(); pointer("dbl", rect(term), .3); time.sleep(.8); key(KA, "cmd"); qax("text", S); key(RETURN); time.sleep(1.5)
    open_item("Text conversation"); send(L); wait(lambda: len(db("select 1 from messages where role='assistant'")) == 2, 90, "second answer"); time.sleep(3); o = order(); check("three tabs to start", o == [F, S, L], o)
    def under(x): return next((n for n in order() if rect(n)["x"] <= x < rect(n)["x"] + rect(n)["w"]), None)
    def close_under(label, x):
        """The pointer stays on the tab: it goes from the drop to the close button of that tab."""
        o0, s0, t = order(), on(), under(x); qax("click", *close_spot(t)); time.sleep(2); a = snap(label); got = order(a)
        check(label + ": the click closes the tab under the pointer and no other", got == [n for n in o0 if n != t], {"before": o0, "tab under the pointer": t, "after": got, "selected": [s0, on(a)]})
        if t not in got: reopen(label + "-back", t)
        return t
    def from_close():
        for n in (1, 2, 3):
            pick(S); park(); b = spot(F, .5); drag("1-pre-click-%d" % n, close_spot(S), b); close_under("1-click-after-a-drag-from-a-close-button-%d" % n, b[0])
        for n in (1, 2, 3):
            pick(S); park(); o0 = order(); drag("2-pre-drag-%d" % n, close_spot(S), spot(F, .5)); drag("2-drag-%d" % n, close_spot(F), spot(L, .85)); a = order()
            check("a drag from the close button right after a drag moves and closes nothing, %d" % n, a == o0, {"before": o0, "after": a})
    section("after a drag from a close button", from_close)
    def reorder():
        for n in (1, 2, 3):
            pick(S); park(); o0 = order(); b = spot(o0[0], .6); drag("3-reorder-%d" % n, spot(o0[2], .3), b); a = order(); check("a normal drag moves the last tab to the second place, %d" % n, a == [o0[0], o0[2], o0[1]], {"before": o0, "after": a}); close_under("3-click-after-a-reorder-%d" % n, b[0])
        for n in (1, 2):
            pick(S); park(); o0 = order(); b = spot(o0[2], .85); drag("4-reorder-%d" % n, spot(o0[0], .3), b); a = order(); check("a normal drag moves the first tab to the end, %d" % n, a == o0[1:] + o0[:1], {"before": o0, "after": a}); close_under("4-click-on-the-moved-tab-%d" % n, b[0])
    section("after a normal drag", reorder)
    def twice():
        for n in (1, 2):
            pick(S); park(); o0 = order(); x, y = close_spot(o0[0]); front(); qax("click", x, y); time.sleep(1.5); snap("5-closed-once-%d" % n); mid = order(); t = under(x); qax("click", x, y); time.sleep(1.5); a = snap("5-closed-twice-%d" % n)
            info("two clicks at the same place", {"before": o0, "after the first": mid, "under the pointer": t, "after the second": order(a)})
            for z in (F, S, L):
                if z not in order(): reopen("5-back-%d" % n, z)
            check("all three tabs are back, %d" % n, sorted(order()) == sorted([F, S, L]), order())
    section("two closes in a row", twice)
    def single():
        for n in (1, 2, 3):
            pick(S); park(); front(); qax("click", *spot(F, .3)); time.sleep(1.5); t = snap("6-single-click-%d" % n); b = box(t) or {}; check("a single click on a conversation tab puts the focus in the message box, %d" % n, on(t) == F and b.get("focused"), {"selected": on(t), "message box focused": b.get("focused")})
    section("single click", single)
    def double():
        for n in range(1, 6):
            new = "chat %d" % n; m = rows()["messages"]; pick(S); park(); front(); qax("dbl", *spot(F, .3)); time.sleep(1); t = snap("7-double-click-%d" % n); focused = bool((box(t) or {}).get("focused"))
            key(KA, "cmd"); qax("text", new); time.sleep(.6); t = snap("7-typed-%d" % n); value = (box(t) or {}).get("value") or ""
            if new in value: key(KA, "cmd"); key(51); time.sleep(.5)
            else: key(RETURN); time.sleep(1.5)
            snap("7-renamed-%d" % n); o1 = order(); check("a double click on a conversation tab that is not selected renames it, %d" % n, new in o1 and not focused and new not in value and rows()["messages"] == m, {"message box focused": focused, "message box": value, "tabs": o1, "conversations": [c[1] for c in convs()]})
            if new in o1: pick(new); park(); front(); qax("dbl", *spot(new, .3)); time.sleep(1); key(KA, "cmd"); qax("text", F); key(RETURN); time.sleep(1.5); snap("7-restored-%d" % n)
    section("double click", double); alive("fixes"); quit_()


# --- PR 444: the rename field after a double click on a conversation tab that is not selected (earlier QA)
def pr444():
    put(DMG); conv, term = setup(); pointer("dbl", rect(term), .3); time.sleep(.8); key(KA, "cmd"); qax("text", S); key(RETURN); time.sleep(1.5)
    open_item("Text conversation"); send(L); wait(lambda: len(db("select 1 from messages where role='assistant'")) == 2, 90, "second answer"); time.sleep(3); o = order(); check("three tabs to start", o == [F, S, L], o)
    m0 = rows()["messages"]; now = {F: F, L: L}; count = [0]; QUICK = os.environ.get("QUICK") == "1"
    def val(t=None): return (box(t) or {}).get("value") or ""
    def foc(t=None): return bool((box(t) or {}).get("focused"))
    def title_db(x): return x in [c[1] for c in convs()]
    def types(label, before=""):
        """Types with no click first. The text must go into the message box."""
        t = tree(); f = foc(t); v0 = val(t); qax("text", "zq"); time.sleep(.6); t = snap(label); v = val(t); ok = f and v == before + "zq"
        if "zq" in v: key(51); key(51); time.sleep(.3)
        return check(label + ": the message box has the focus and takes the text", ok and val() == before, {"focused": f, "value before": v0, "value after typing": v, "selected": on(t)})
    def copied(everything=False):
        """What Command-C takes from the element that has the focus. The rename field is inside a tab, so the accessibility tree does not list it."""
        sp.run(["pbcopy"], input="NOTHING", text=True)
        if everything: key(KA, "cmd")
        key(8, "cmd"); time.sleep(.3); return cmd("pbpaste")[1]
    def dbl(who, start, gap, label, draft=""):
        """Double click on the tab of a conversation, from another tab. True when the rename field is open with the focus and its text selected."""
        pick(start); park(); front(); qax("dbl", *spot(now[who], .3), gap); time.sleep(1); t = snap(label + "-open")
        got = {"gap ms": gap, "from": start, "copied with no click": copied(), "message box": val(t), "message box focused": foc(t)}
        return got["copied with no click"] == now[who] and not got["message box focused"] and got["message box"] == draft, got
    def rename_to(who, start, gap, label, draft="", end="enter", rush=False):
        count[0] += 1; new = "name %d" % count[0]; old = now[who]; o0 = order(); at = o0.index(old)
        if rush: pick(start); park(); front(); qax("dbl", *spot(old, .3), gap); ok, got = True, {"gap ms": gap, "from": start, "typed after the click, s": rush}; time.sleep(rush); qax("text", new)
        else: ok, got = dbl(who, start, gap, label, draft); qax("text", new)
        time.sleep(.6); t = snap(label + "-typed"); got["message box after typing"] = val(t); got["message box focused after typing"] = foc(t)
        if new in val(t):
            check(label, False, got); key(KA, "cmd"); key(51)
            if draft: qax("text", draft)
            time.sleep(1.2); return False
        got["the field holds"] = copied(True); ok = ok and got["the field holds"] == new and val(t) == draft and not foc(t)
        if end == "enter": key(RETURN)
        elif end == "esc": key(ESC)
        elif end == "transcript": w = window(t); qax("click", w[0] + w[2] * .6, w[1] + w[3] * .62)
        elif end == "box": b = box(t); qax("click", b["x"] + b["w"] * .5, b["y"] + b["h"] / 2)
        time.sleep(1.5); t = snap(label + "-end"); o1 = order(t); want = old if end == "esc" else new
        now[who] = o1[at] if len(o1) == len(o0) else now[who]
        got.update({"tabs": o1, "title on disk": title_db(want), "message box at the end": val(t), "message box focused at the end": foc(t), "copied at the end": copied()})
        ok = ok and want in o1 and (end != "esc" or new not in o1) and got["title on disk"] and got["copied at the end"] not in (old, new) and got["message box at the end"] == draft and (end != "box" or got["message box focused at the end"])
        return check(label, ok, got)
    def from_terminal():
        for name, gap, n in (("normal", 70, 3), ("fast", 15, 3), ("slow", 330, 3)):
            for i in range(n): rename_to(F, S, gap, "1 from a terminal, %s, %d" % (name, i + 1))
        for i in range(2): rename_to(F, S, 70, "1 from a terminal, typing 0.3 s after, %d" % (i + 1), rush=.3)
    def pace():
        """How soon after the second click the typing can start."""
        for wait_ in (.3, .6, 1):
            for i in range(4): rename_to(F, S if i % 2 == 0 else now[L], 70, "8 typing %.1f s after the double click, %d" % (wait_, i + 1), rush=wait_)
    if os.environ.get("ROUND") != "2": section("1 from a terminal tab", from_terminal)
    def from_conversation():
        for name, gap, n in (("normal", 70, 3), ("fast", 15, 3), ("slow", 330, 2)):
            for i in range(n): rename_to(F, now[L], gap, "2 from a conversation, %s, %d" % (name, i + 1))
        for i in range(2): rename_to(F, now[L], 70, "2 from a conversation, typing 0.3 s after, %d" % (i + 1), rush=.3)
        rename_to(L, now[F], 70, "2 the other conversation, normal")
    if os.environ.get("ROUND") != "2": section("2 from a conversation tab", from_conversation)
    if QUICK: alive("quick"); quit_(); return
    def single():
        for i, start in enumerate((S, now[L], S, now[L])):
            pick(start); park(); front(); qax("click", *spot(now[F], .3)); time.sleep(1.5); types("3 single click from %s %d" % ("a terminal" if start == S else "a conversation", i + 1))
    if os.environ.get("ROUND") != "2": section("3 single click", single)
    def ends():
        for end in ("enter", "esc", "transcript", "box"):
            for start in (S, now[L]):
                label = "4 %s from %s" % (end, "a terminal" if start == S else "a conversation"); rename_to(F, start, 70, label, end=end)
                front(); qax("click", *spot(now[F], .3)); time.sleep(1.5); types(label + ", then a click on the same tab")
                pick(S); front(); qax("click", *spot(now[F], .3)); time.sleep(1.5); types(label + ", then away and a click on the tab")
        for start in (S, now[L]):
            label = "4 a click on another conversation tab saves, from %s" % ("a terminal" if start == S else "a conversation")
            who = F; ok, got = dbl(who, start, 70, label); new = "tab %d" % count[0]; count[0] += 1; qax("text", new); time.sleep(.5); front(); qax("click", *spot(now[L], .3)); time.sleep(1.5); t = snap(label + "-end"); got.update({"tabs": order(t), "selected": on(t), "want selected": now[L]})
            if new in order(t): now[who] = new
            check(label, ok and now[who] == new and on(t) == now[L] and title_db(new), got); types(label + ", then type")
    if os.environ.get("ROUND") != "2": section("4 Enter, Escape, click outside", ends)
    def row(x): return wait(lambda: next((r for r in tree() if r["role"] == "AXRow" and any(n.startswith(x) for n in names(r))), None), 15, "row of " + x)
    def click_row(x): r = row(x); front(); qax("click", r["x"] + r["w"] * .45, r["y"] + 14); time.sleep(2)
    def lists():
        for i, start in enumerate((S, now[L])): pick(start); park(); click_row(now[F]); check("5 the row opens the conversation %d" % (i + 1), on() == now[F], strip()); types("5 open from the list %d" % (i + 1))
        pick(S); park(); pointer("mid", rect(now[F]), .3); time.sleep(2); gone = now[F] not in order(); front(); key(17, "cmd,shift"); time.sleep(3); check("5 Shift+Command+T opens the closed conversation again", gone and on() == now[F], [gone, strip()]); types("5 the conversation that was closed and opened again")
        ok, got = dbl(F, S, 70, "5 rename open, then the list"); qax("text", "row name"); time.sleep(.5); click_row(now[L]); t = snap("5 rename open, then the list-end"); got.update({"tabs": order(t), "selected": on(t)}); ok = ok and "row name" in order(t) and on(t) == now[L] and title_db("row name")
        if "row name" in order(t): now[F] = "row name"
        check("5 a click on the list with the rename field open saves the name and opens the other conversation", ok, got); types("5 rename open, then the list, then type")
    def drafts():
        d1, d2 = "draft one stays", "draft two stays"
        def on_disk(d): return d in [r[3] for r in rows()["conversations"]]
        pick(now[F]); fill(d1); time.sleep(1.5); pick(now[L]); fill(d2); time.sleep(1.5); snap("6 drafts")
        for i, (start, gap, end) in enumerate(((S, 70, "enter"), (S, 15, "enter"), (S, 330, "enter"), (L, 70, "enter"), (S, 70, "esc"), (L, 15, "transcript"), (S, 70, "box"))):
            rename_to(F, now[start] if start == L else start, gap, "6 draft %d, %s, gap %d, %s" % (i + 1, "from a terminal" if start == S else "from a conversation", gap, end), draft=d1, end=end)
        pick(now[L]); check("6 the draft of the other conversation is the same", val() == d2, val()); pick(now[F]); check("6 the draft of the renamed conversation is the same", val() == d1, val()); time.sleep(1); check("6 both drafts are on disk", on_disk(d1) and on_disk(d2), [r[1::2] for r in rows()["conversations"]]); snap("6 drafts-end")
    section("6 drafts", drafts)
    pick(now[F]); fill("", True); pick(now[L]); fill("", True); time.sleep(1); section("5 the list", lists); section("8 how soon", pace)
    def fresh_():
        for i, start in enumerate((S, now[L])):
            pick(start); o0 = order(); r = wait(lambda: find("AXPopUpButton", "^New tab$"), 10, "New tab"); pointer("click", r); time.sleep(.8); snap("7 menu %d" % (i + 1)); it = wait(lambda: find("AXMenuItem", "Text conversation"), 10, "menu item"); pointer("click", it); time.sleep(2.5); o1 = order(); check("5 New tab, Text conversation opens a new tab %d" % (i + 1), len(o1) == len(o0) + 1, [o0, o1]); types("5 new conversation %d" % (i + 1))
        send("QA3169-THIRD"); wait(lambda: len(db("select 1 from messages where role='assistant'")) == 3, 60, "third answer"); time.sleep(2); t = snap("7 third"); check("5 the new conversation sends and stays ready to type", foc(t) and "QA3169-THIRD" in [m[2] for m in rows()["messages"]], {"focused": foc(t), "tabs": order(t)})
        m = rows()["messages"]; x = on(); now["N"] = x; rename_to("N", S, 70, "5 the new conversation renames too"); check("the messages are the same after the last rename", rows()["messages"] == m)
    check("no message was sent by a rename", rows()["messages"] == m0, len(rows()["messages"]))
    section("5 new conversation", fresh_); want = sorted(order()); alive("pr444"); quit_(); start("second start"); time.sleep(8); t = snap("second-start"); check("the names are the same after a restart", sorted(order(t)) == want, {"before": want, "after": order(t)}); quit_()


os.makedirs(O, exist_ok=True)
try: {"before": before, "after": after, "drag_control": drag_control, "drag_fix": drag_fix, "extra": extra, "after_fixes": after_fixes, "pr444": pr444}[CASE]()
except Exception as e:
    traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:4000])
time.sleep(4); c = crashes(); check("no crash report of Halv", not c, c); sweep()
if os.path.exists(H + "/claude-fixture.log"): shutil.copy(H + "/claude-fixture.log", O)
if os.path.exists(H + "/.qa/agy.log"): shutil.copy(H + "/.qa/agy.log", O)
json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
print("\nSUMMARY", CASE); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
print("RESULT %s: %d pass, %d fail" % (CASE, sum(r["ok"] is True for r in results), len(bad))); sys.exit(1 if bad else 0)
