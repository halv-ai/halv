#!/usr/bin/env python3
"""drive.py <head|control> <out> <app> <unused>: a queued message and Cmd+Q on macOS. Based on qa-settings-menu/drive.py.

The app is not changed. Input is real pointer and key events, output is the accessibility tree and the screen."""
import glob, json, os, re, shutil, sqlite3, stat, subprocess as sp, sys, time, traceback
CASE, O, DMG, OLD = sys.argv[1:5]
Q = os.path.dirname(os.path.abspath(__file__)); BIN = os.environ["TOOLS"]; T = os.environ["RUNNER_TEMP"]
H = "/private/tmp/qa/h"; APP = "/Applications/Halv.app"; DATA = H + "/Library/Application Support/ai.halv.app"; DB = DATA + "/halv.sqlite3"
F, N, L, A = "QA433-FIRST", "QA433-NEXT", "QA433-LAST", "QA433-AFTER"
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
            c, out = cmd("osascript", "-l", "JavaScript", os.path.dirname(Q) + "/scripts/smoke-signed-macos/driver.js", "gatekeeper", t=60)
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


def crashes():
    out = []
    for d in (os.path.expanduser("~/Library/Logs/DiagnosticReports"), "/Library/Logs/DiagnosticReports", H + "/Library/Logs/DiagnosticReports"):
        for f in glob.glob(d + "/*"):
            if "halv" in os.path.basename(f).lower() and os.path.getmtime(f) > T0: out.append(f); shutil.copy(f, O)
    return out


# --- the screens
def onboard():
    """The first screens of a new profile, up to the launcher of the project. The guided first task is skipped."""
    folder, end = bool(db("select 1 from projects where root_path like '%/alpha'")), time.time() + 240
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
    x = text(t); note = next((n for n in NOTES if n in x), None)
    return {"queue": q, "box": (b or {}).get("value"), "note": note, "running": bool(find("AXButton", "^Stop response$", t))}
RUNS, HELD = "Sends after the current response.", "The queue waits until you send again."
NOTES = ("The first message did not send. " + HELD, HELD, RUNS)
def tab(rx):
    """Selects a tab with the pointer. The accessibility press action closes a tab here, see ax_press_on_a_tab."""
    r = wait(lambda: next((x for x in tabs() if any(re.search(rx, n) for n in names(x))), None), 15, "tab " + rx); pointer("click", r, .3); time.sleep(2)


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
        if m and int(m[1]) not in skip: s = re.findall(r"QA433-[A-Z0-9]+", json.loads(m[2])); out.append(s[-1] if s else m[2][:80])
    return out
def ctl(**kw):
    for k, v in kw.items():
        p = H + "/" + {"startup": ".fake-startup-delay", "delay": ".fake-claude-delay", "hold": ".fake-claude-hold", "fail": ".fake-claude-fail"}[k]
        if v is None: os.path.exists(p) and os.remove(p)
        else: open(p, "w").write(str(v))


# --- the start of a case
def put(app):
    shutil.rmtree(APP, ignore_errors=True); c, out = cmd("ditto", app, APP, t=180); assert c == 0, out
    cmd("xattr", "-dr", "com.apple.quarantine", APP)
    info("app", {"version": cmd("/usr/libexec/PlistBuddy", "-c", "Print :CFBundleShortVersionString", APP + "/Contents/Info.plist")[1], "sha256": cmd("shasum", "-a", "256", APP + "/Contents/MacOS/halv")[1], "macOS": cmd("sw_vers", "-productVersion")[1]})

# --- queued messages and Quit
TPL = "/private/tmp/qa/template"; CONTROL = CASE == "control"
def template():
    """One profile after the first screens, closed with Cmd+Q. Each case starts from a copy at the same path."""
    profile(); start(); onboard(); snap("template"); info("app menu", [(json.loads(l)["title"], json.loads(l)["char"]) for l in qax("menubar", pid())[1].splitlines() if l.startswith("{")])
    leave("Cmd+Q"); sweep(); shutil.rmtree(TPL, ignore_errors=True); shutil.copytree(H, TPL, symlinks=True, ignore=lambda d, n: [x for x in n if stat.S_ISSOCK(os.lstat(d + "/" + x).st_mode) or stat.S_ISFIFO(os.lstat(d + "/" + x).st_mode)])
def fresh(**kw):
    sweep(); shutil.rmtree(H, ignore_errors=True); shutil.copytree(TPL, H, symlinks=True); open(H + "/claude-fixture.log", "w").close(); ctl(**kw); start(); onboard()
def convs(): return [r[0] for r in db("select id from conversations order by rowid")]
def clis(): return [l for l in cmd("pgrep", "-fl", H + "/.qa/bin/claude")[1].splitlines() if "stream-json" in l]
def leave(how):
    """Ends the app as a user does. The time is from the key press to the end of the process."""
    if how == "SIGKILL": p = pid(); os.kill(p, 9); log("SIGKILL", p); wait(lambda: not pid(), 10, "end of the process", .05); time.sleep(2); return
    front(); time.sleep(.3); p, who, t = pid(), qax("who")[1], time.time()
    if how == "Cmd+Q": key(KQ, "cmd")
    else: log("menu:", qax("menupress", p, how))
    end = time.time() + 25
    while time.time() < end and pid(): time.sleep(.05)
    ok = not pid(); check("%s ends the app, with no other window or question" % how, ok, {"front": who, "seconds": round(time.time() - t, 2)})
    if not ok: snap("still-running"); kill9()
    # Nothing else is stopped here: what the app leaves running is there at the next start, as for a user.
    time.sleep(2); info("processes left after " + how, {"cli": clis(), "app": [c for _, c in ps() if "Halv.app" in c]})
def queued(s):
    """One message in the queue of the open conversation, sent with Enter."""
    send(s); wait(lambda: s in ui()["queue"], 15, s + " in the queue row")
def begin(accepted, *more):
    fresh(**({"hold": 600} if accepted else {"startup": 600})); had = set(convs()); open_item("Text conversation"); send(F)
    wait(lambda: ("holding" if accepted else "startup delay") in cli(), 60, "FIRST in progress"); time.sleep(2)
    for m in more: queued(m); time.sleep(1.5)
    return next(c for c in convs() if c not in had)
def reopen(n, cid, want):
    """want: the messages that must be there once each, in order. Nothing goes out until the user sends."""
    old = cli_pids(); ctl(startup=None, hold=None); start("reopen"); time.sleep(9); st, u = state(cid), ui(); snap(n + "-reopened")
    check(n + ": nothing lost or doubled, in order", st == {"history": [F], "queue": want, "draft": ""}, st)
    check(n + ": the app shows the queue, held", u["queue"] == want and u["note"] == HELD and not u["box"] and not u["running"], u)
    check(n + ": nothing goes out by itself", prompts(old) == [], prompts(old)); check(n + ": integrity_check", db("pragma integrity_check") == [("ok",)]); return old
def drain(n, cid, old, want):
    send(A)
    try: wait(lambda: len(prompts(old)) >= len(want) + 1 and not state(cid)["queue"] and not ui()["running"], 60, "drained queue")
    except AssertionError as e: log(e)
    time.sleep(5); st = state(cid); snap(n + "-drained")
    check(n + ": a new Send releases all, once each and in order", prompts(old) == want + [A], prompts(old))
    check(n + ": the history has each message once", st == {"history": [F, *want, A], "queue": [], "draft": ""}, st)
    leave("Cmd+Q"); old = cli_pids(); start("last open"); time.sleep(8); st = state(cid); snap(n + "-last-open")
    check(n + ": nothing comes back later", st == {"history": [F, *want, A], "queue": [], "draft": ""} and prompts(old) == [] and not ui()["queue"], {"state": st, "prompts": prompts(old)}); leave("SIGKILL")


def quits(n, how, accepted, *more, again=False):
    cid = begin(accepted, *more); st, u = state(cid), ui(); snap(n + "-queued"); log("live", json.dumps(st), json.dumps(u))
    check(n + ": the queue is on the screen, FIRST runs", u["queue"] == list(more) and u["running"] and u["note"] == RUNS, u)
    check(n + ": the CLI has the intended state", prompts() == ([F] if accepted else []), prompts())
    if not CONTROL: check(n + ": the queue is in SQLite before the end", st == {"history": [F], "queue": list(more), "draft": ""}, st)
    leave(how); log("STATE after", how, json.dumps(state(cid)))
    if CONTROL:
        ctl(startup=None, hold=None); start("reopen"); time.sleep(9); st, u = state(cid), ui(); snap(n + "-reopened")
        check(n + ": control, the queued messages are lost", st == {"history": [F], "queue": [], "draft": ""} and not u["queue"] and not u["box"], {"state": st, "ui": u}); leave("SIGKILL"); return
    old = reopen(n, cid, list(more))
    if again: leave("Cmd+Q"); old = reopen(n + ", second Cmd+Q while held", cid, list(more))
    drain(n, cid, old, list(more))
def race(ms):
    """Cmd+Q right after the Enter that queues NEXT. NEXT must be in one place only: the queue or the draft."""
    n = "Cmd+Q %d ms after Enter" % ms; cid = begin(True); fill(N); front(); c = cmd(BIN + "/qax", "enterquit", str(ms)); wait(lambda: not pid(), 25, "end of the app", .05); st = state(cid); log(c, "STATE", json.dumps(st)); time.sleep(2)
    ctl(hold=None); old = cli_pids(); start("reopen"); time.sleep(9); s2, u = state(cid), ui(); snap(n)
    check(n + ": NEXT is there one time and stays unsent", s2["history"] == [F] and s2["queue"] + ([s2["draft"]] if s2["draft"] else []) == [N] and prompts(old) == [], {"after quit": st, "reopened": s2, "ui": u, "prompts": prompts(old)}); leave("SIGKILL")
def two():
    """Two conversations run and each has a queue. After Cmd+Q, a Send in one must not release the other."""
    n = "two conversations"; c1 = begin(True, N); f2, n2 = "QA433-SECOND", "QA433-WAITS"
    open_item("Text conversation"); send(f2); wait(lambda: f2 in prompts(), 60, "SECOND at the CLI"); time.sleep(2); queued(n2); time.sleep(1.5); c2 = next(c for c in convs() if c != c1); snap(n + "-queued")
    leave("Cmd+Q"); old = cli_pids(); ctl(hold=None); start("reopen"); time.sleep(9); u = ui(); snap(n + "-reopened"); a, b = state(c1), state(c2)
    check(n + ": each queue comes back in its conversation", a == {"history": [F], "queue": [N], "draft": ""} and b == {"history": [f2], "queue": [n2], "draft": ""}, [a, b]); check(n + ": nothing goes out by itself", prompts(old) == [], prompts(old))
    check(n + ": the open conversation shows only its queue", u["queue"] == [n2] and u["note"] == HELD, u)
    send(A); time.sleep(12); snap(n + "-one-sent"); a, b = state(c1), state(c2)
    check(n + ": Send releases only that conversation", prompts(old) == [n2, A] and a["queue"] == [N] and a["history"] == [F] and b == {"history": [f2, n2, A], "queue": [], "draft": ""}, {"prompts": prompts(old), "states": [a, b]})
    tab(titles()[0]); u = ui(); snap(n + "-first-tab"); check(n + ": the other queue stays held", u["queue"] == [N] and u["note"] == HELD, u); leave("SIGKILL")
def image():
    """A queued message with a pasted image comes back with the image."""
    n = "image"; cid = begin(True); png = sorted(x for x in os.listdir(O) if x.endswith(".png"))[0]
    cmd("sips", "-Z", "64", O + "/" + png, "--out", H + "/tmp/i.png"); log(cmd("osascript", "-e", 'set the clipboard to (read (POSIX file "%s/tmp/i.png") as «class PNGf»)' % H))
    fill(N); key(9, "cmd"); time.sleep(3); snap(n + "-pasted"); key(RETURN); wait(lambda: N in ui()["queue"], 15, "NEXT in the queue row"); time.sleep(1.5)
    q = lambda: [len(x.get("attachments") or []) for x in json.loads((db("select queue from held_queues where conversation_id=?", cid) or [["[]"]])[0][0])]
    info("image: attachments in SQLite before Quit", q()); leave("Cmd+Q"); old = reopen(n, cid, [N]); check(n + ": the image is in the restored queue", q() == [1], q())
    send(A); time.sleep(12); snap(n + "-drained"); got = re.findall(r"images #\d+ (\d+) (QA433-[A-Z0-9]+)", cli()); check(n + ": the CLI gets NEXT with one image, one time", [g for g in got if g[1] == N] == [("1", N)] and prompts(old) == [N, A], got); leave("SIGKILL")


def run(fn, *a, **kw):
    global shots
    log("=====", fn.__name__, a, kw)
    try: fn(*a, **kw)
    except Exception as e: traceback.print_exc(); check("%s %s finished" % (fn.__name__, a), False, str(e)); snap("error"); log("text on the screen:\n" + text()[:3000])
    if os.path.exists(H + "/claude-fixture.log"): shutil.copy(H + "/claude-fixture.log", O + "/fixture-%02d.log" % shots)


os.makedirs(O, exist_ok=True); put(DMG); run(template)
run(quits, "Cmd+Q", "Cmd+Q", True, N, again=True)
run(quits, "Cmd+Q before FIRST is accepted", "Cmd+Q", False, N, L)
if not CONTROL:
    run(quits, "Quit and Stop Agents", "Quit and Stop Agents", True, N, L); run(quits, "SIGKILL", "SIGKILL", True, N, L)
    for ms in (0, 100, 300): run(race, ms)
    run(two); run(image)
time.sleep(4); c = crashes(); check("no crash report of Halv", not c, c); sweep()
json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
print("\nSUMMARY", CASE); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]
print("RESULT %s: %d pass, %d fail" % (CASE, sum(r["ok"] is True for r in results), len(bad))); sys.exit(1 if bad else 0)
