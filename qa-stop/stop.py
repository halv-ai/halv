#!/usr/bin/env python3
"""stop.py <out> <dmg>: early Stop on the signed macOS package. The app is not changed. Input is real pointer and key
events, output is the accessibility tree, the screen, the log of the fake CLI and a read of the SQLite file."""
import glob, json, os, re, shutil, sqlite3, subprocess as sp, sys, time, traceback
O, DMG = sys.argv[1:3]; CASE = "early stop"; NEWV = os.environ["NEW_VERSION"]; ONLY = os.environ.get("ONLY", "")
Q = os.path.dirname(os.path.abspath(__file__)); BIN = os.environ["TOOLS"]; T = os.environ["RUNNER_TEMP"]
H = "/private/tmp/qa/h"; APP = "/Applications/Halv.app"; DATA = H + "/Library/Application Support/ai.halv.app"; DB = DATA + "/halv.sqlite3"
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


def profile(cli):
    sweep(); shutil.rmtree(H, ignore_errors=True)
    for d in ("Library/Application Support", "tmp", ".qa/bin", "alpha"): os.makedirs(H + "/" + d)
    shutil.copy(Q + "/fake.py", H + "/.qa/bin/" + cli); os.chmod(H + "/.qa/bin/" + cli, 0o755)
    # Placeholder sign-in markers. No real credential.
    files = {".claude.json": '{"oauthAccount":{"emailAddress":"qa@halv-qa.invalid","organizationUuid":"00000000-0000-4000-8000-000000000000","organizationName":"QA fixture"}}'} if cli == "claude" else {".codex/auth.json": '{"auth_mode":"chatgpt","OPENAI_API_KEY":null}'}
    for f, v in {**files, "alpha/README.md": "# alpha\n", "cli.jsonl": ""}.items():
        os.makedirs(os.path.dirname(H + "/" + f), exist_ok=True)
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
def alive(label): check(label + ": the app is still running", bool(pid()))


# --- early Stop
NAMES = {"claude": "Claude Code", "codex": "Codex"}; DELAYS = (0, 60, 150, 400, 600, 800, 1000); table = []
def events(tok=None):
    out = [json.loads(l) for l in open(H + "/cli.jsonl").read().splitlines() if l.strip()]
    return [e for e in out if tok is None or e.get("token") == tok]
def history(cid): return [dict(role=r, content=c, error=bool(e)) for r, c, e in db("select role,content,error from messages where conversation_id=? order by rowid", cid)] if cid else []
def convs(tok): return [r[0] for r in db("select distinct c.id from conversations c left join messages m on m.conversation_id=c.id where c.draft like ? or c.title like ? or m.content like ?", *["%" + tok + "%"] * 3)]
def empty_convs(): return [r[0] for r in db("select c.id from conversations c where coalesce(c.draft,'')='' and not exists (select 1 from messages m where m.conversation_id=c.id)")]
def button(t): return next((n for r in t if r["role"] == "AXButton" for n in names(r) if n in ("Send message", "Stop response", "Queue message after the current response")), None)
def chips(t): return sorted({n for r in t if r["role"] in ("AXButton", "AXImage") for n in names(r) if re.search(r"\.png$", n)})
def dismiss():
    if find("AXButton", "^Keep going without it$"): press("AXButton", "^Keep going without it$", 3)
def paste(png):
    c, out = cmd("osascript", "-e", 'set the clipboard to (read (POSIX file "%s") as «class PNGf»)' % png); pointer("click", box()); key(9, "cmd"); time.sleep(2)
    if chips(tree()): return "pasteboard"
    log("paste gave no chip", c, out); press("AXButton", "^Attach PNG", 5); time.sleep(2); key(KG, "cmd,shift"); time.sleep(1.5); qax("text", png); time.sleep(1); key(RETURN); time.sleep(1.5)
    if not press("AXButton", "^(Open|Choose|Upload)$", 4): key(RETURN)
    time.sleep(2); return "file panel"
def answered(tok, t): return wait(lambda: any(e["ev"] == "completed" for e in events(tok)) and any(h["role"] == "assistant" and "END-" + tok in h["content"] for c in convs(tok) for h in history(c)), t, "whole answer to " + tok)


def one(cli, kind, ms, attach=False, again=""):
    """One row: Send, Stop <ms> after Stop shows, 9 s of watching, then the next Send of the user."""
    base = "QA3734%s%s%04d%s%s" % (cli[1].upper(), kind[0].upper(), ms, "A" if attach else "", again); slow, fast, seed = base + "S", base + "F", base + "P"; label = "%s %s %d ms%s%s" % (NAMES[cli], kind, ms, " + image" if attach else "", " (%s)" % again if again else "")
    log("=====", label); row = dict(cli=cli, kind=kind, offset=ms, attach=attach, label=label, problems=[]); bad = row["problems"].append
    open_item("Text conversation"); wait(box, 20, "composer"); dismiss()
    if kind == "ongoing":
        send("First message " + seed); answered(seed, 40); wait(lambda: button(tree()) == "Send message", 20, "idle composer"); time.sleep(1.5); dismiss()
    prompt = "Write the report " + slow; fill(prompt); time.sleep(1.2)
    if attach: row["attached_by"] = paste(O + "/qa-image.png"); row["chips_before"] = chips(tree()); assert row["chips_before"], "the composer took no image"; pointer("click", box())
    assert (box() or {}).get("value") == prompt, "composer text before Send: %r" % (box() or {}).get("value")
    empties = set(empty_convs()); front(); video = None
    if attach or os.environ.get("VIDEO"): video = sp.Popen(["screencapture", "-x", "-v", "-V", "9", "%s/%s.mov" % (O, base)], stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL); time.sleep(2.5)
    c, out = cmd(BIN + "/stopclick", str(pid()), str(ms), "3000", t=40); log("stopclick", c, out); k = json.loads(out.splitlines()[-1]) if out else {"error": "no output"}
    row["click"] = k
    if "stop" not in k: row["result"] = "GAP"; bad("the driver did not press Stop: " + str(k.get("error"))); snap(base + "-gap"); return row
    row["send_to_stop_shown"] = round(k["seen"] - k["send"]); row["real_delay"] = round(k["stop"] - k["seen"]); row["send_to_stop"] = round(k["stop"] - k["send"]); row["read_window"] = round(k["seen"] - k["not_yet"])
    snap(base + "-1-after-stop"); time.sleep(max(0, 9 - (time.time() - k["stop"] / 1000))); t = snap(base + "-2-settled")
    if video:
        try: video.wait(timeout=15)
        except sp.TimeoutExpired: row["video"] = "the recorder did not end"; video.kill(); video.wait()
    b, ev, ids = (box(t) or {}).get("value") or "", events(slow), convs(base); at = lambda e: round(e["t"] - k["stop"])
    row["prompt_at_cli"] = next((at(e) for e in ev if e["ev"] == "prompt"), None); row["interrupt_at_cli"] = next((at(e) for e in ev if e["ev"] == "control"), None)
    row["pieces"] = sum(e["ev"] == "piece" for e in ev); row["pieces_after_stop"] = sum(e["ev"] == "piece" and at(e) > 0 for e in ev); row["cli_end"] = next((e["ev"] for e in ev if e["ev"] in ("completed", "interrupted")), None)
    row["idle_after"] = next((x[0] - round(k["stop"] - k["send"]) for x in k["labels"] if x[1] in ("Send message",) and x[0] > k["stop"] - k["send"]), None)
    row["composer"] = b; row["button"] = button(t); row["chips"] = chips(t); row["conversations"] = [dict(id=i, draft=(db("select draft from conversations where id=?", i) or [[None]])[0][0], messages=history(i)) for i in ids]
    row["new_empty"] = [x for x in empty_convs() if x not in empties]; h = [m for x in row["conversations"] for m in x["messages"]]; shown = text(t)
    kept = [m for m in h if m["role"] == "assistant" and slow in m["content"]]; row["kept_pieces"] = max([len(re.findall(r"piece \d+\.", m["content"])) for m in kept] or [0]); in_history = sum(m["role"] == "user" and slow in m["content"] for m in h)
    row["text_is_in"] = [n for n, v in (("composer", slow in b), ("history", in_history)) if v]
    if k.get("pointer_in_button") is False: row["note"] = "Stop had moved or resized under the pointer"
    if row["cli_end"] == "completed" or "END-" + slow in shown: bad("the answer went on to its end after Stop")
    if row["button"] != "Send message": bad("the composer is not idle 9 s after Stop: %s" % row["button"])
    if not row["text_is_in"]: bad("the text is neither in the composer nor in the history")
    if in_history > 1: bad("the message is in the history %d times" % in_history)
    if row["new_empty"]: bad("an empty conversation is left")
    if row["prompt_at_cli"] is None and kind == "new" and b != prompt: bad("the prompt never reached the CLI and is not back in the composer")
    if row["prompt_at_cli"] is not None and row["prompt_at_cli"] > 1500: bad("the stopped prompt was sent later")
    if attach and b == prompt and not row["chips"]: bad("the text came back without the image")
    if row["pieces"] and not row["kept_pieces"]: bad("the partial answer was not saved")
    if row["pieces"] and "%s piece 1." % slow not in shown: bad("the partial answer is not on the screen")
    back = ""
    if not row["text_is_in"]:
        try: [(pointer("click", find("AXRow", x)), time.sleep(2)) for x in ("^Hello", seed)]; back = (box() or {}).get("value") or ""; snap(base + "-2b-other-tab-and-back")
        except Exception as e: row["switch_error"] = str(e)
        row["composer_after_switch"] = back
    # The next Send: the text that came back as it is, or a new message.
    if attach and row["chips"]: press("AXButton", r"^Remove .*\.png$", 5)
    nxt = slow if b == prompt else fast; row["next"] = "the same text" if nxt == slow else "a new message"; seen0 = len([e for e in ev if e["ev"] == "prompt"])
    if nxt == slow: pointer("click", box()); key(RETURN)
    else: send("Next message " + fast, clear=bool(b or back))
    try: answered(nxt, 30)
    except AssertionError as e: bad("next Send: %s" % e)
    time.sleep(1.5); t = snap(base + "-3-next"); hs = [m for i in convs(base) for m in history(i)]; full = [m for m in hs if m["role"] == "assistant" and "END-" + nxt in m["content"]]; want = 40 if nxt == slow else 4
    row["next_pieces"] = len(re.findall(re.escape(nxt) + r" piece \d+\.", full[0]["content"])) if full else 0; row["next_on_screen"] = "END-" + nxt in text(t)
    if row["next_pieces"] != want: bad("next Send: %d of %d pieces saved" % (row["next_pieces"], want))
    if not row["next_on_screen"]: bad("next Send: the end of the answer is not on the screen")
    got = [e["token"] for e in events() if e["ev"] == "prompt" and e["token"].startswith(base)]; row["prompts"] = got; count = got.count(slow)
    if count > (1 if nxt == fast or not seen0 else 2) or got.count(nxt) - (seen0 if nxt == slow else 0) != 1: bad("a prompt reached the CLI more than once: %s" % got)
    row["messages_at_end"] = hs; row["drafts_at_end"] = [state(i)["draft"] for i in convs(base)]; row["errors"] = [m["content"][:300] for m in hs if m["error"]]; row["result"] = "FAIL" if row["problems"] else "PASS"; return row


def package():
    c, out = cmd("shasum", "-a", "256", DMG); check("sha256 is the published one", out.split(" ")[0] == os.environ["DMG_SHA256"], out)
    for n, a, need in (("DMG: codesign", ["codesign", "--verify", "--strict", "--verbose=2", DMG], None), ("DMG: stapled ticket", ["xcrun", "stapler", "validate", DMG], None),
                       ("DMG: Gatekeeper", ["spctl", "-a", "-vv", "-t", "open", "--context", "context:primary-signature", DMG], "source=Notarized Developer ID")):
        c, out = cmd(*a, t=180); check(n, c == 0 and (not need or need in out), out)
    v = install(DMG, NEWV); check("the package is version " + NEWV, v == NEWV, v)
    for n, a, need in (("app: codesign", ["codesign", "--verify", "--deep", "--strict", "--verbose=2", APP], None), ("app: Gatekeeper", ["spctl", "-a", "-vv", "-t", "exec", APP], "source=Notarized Developer ID"), ("app: stapled ticket", ["xcrun", "stapler", "validate", APP], None)):
        c, out = cmd(*a, t=180); check(n, c == 0 and (not need or need in out), out)
    out = cmd("codesign", "-dvv", APP)[1]; check("app: team 5M27ARB5C9", "TeamIdentifier=5M27ARB5C9" in out, out)


def run(cli):
    plan = [(k, d, False) for k in ("new", "ongoing") for d in DELAYS] + [("new", 0, True), ("new", 60, True)]
    if ONLY: plan = [p for p in plan if "%s-%d%s" % (p[0], p[1], "-image" if p[2] else "") in ONLY.split(",")]
    profile(cli); start(); onboard(); open_item("Text conversation"); wait(box, 30, "composer"); time.sleep(2); t = snap(cli + "-composer"); info(cli + ": model shown", [n for r in t if r["role"] == "AXPopUpButton" for n in names(r)])
    warm = "QA3734%sWARMP" % cli[1].upper(); send("Hello " + warm); answered(warm, 60); time.sleep(3); dismiss(); snap(cli + "-warm-up"); check(cli + ": the first Send gets its whole answer", True)
    for rep, kind, ms, attach in [("" if n == 0 else "BCDEF"[n - 1], *p) for n in range(int(os.environ.get("REPEAT", "1"))) for p in plan]:
        for again in (rep, rep + "R"):
            try: row = one(cli, kind, ms, attach, again)
            except Exception as e: traceback.print_exc(); row = dict(cli=cli, kind=kind, offset=ms, attach=attach, label="%s %s %d" % (cli, kind, ms), problems=["driver: %s" % e], result="GAP"); snap("%s-%s-%d-error" % (cli, kind, ms))
            table.append(row); json.dump(table, open(O + "/cases.json", "w"), indent=1, ensure_ascii=False)
            log("ROW", row["result"], row["label"], json.dumps({k: v for k, v in row.items() if k not in ("conversations", "messages_at_end", "click", "label", "result")}, ensure_ascii=False))
            if not pid(): check(row["label"] + ": the app is still running", False); start("start after the end of the app"); wait(box, 60, "composer")
            if row["result"] != "GAP": break
            for _ in range(2): key(ESC)
            wait(lambda: button(tree()) != "Stop response", 20, "idle composer")
    check(cli + ": integrity_check", db("pragma integrity_check") == [("ok",)]); shutil.copy(H + "/cli.jsonl", "%s/%s-cli.jsonl" % (O, cli)); alive(cli); quit_()


os.makedirs(O, exist_ok=True)
try:
    package(); cmd("sips", "-s", "format", "png", "-Z", "64", "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericFolderIcon.icns", "--out", O + "/qa-image.png")
    for c in NAMES:
        try: run(c)
        except Exception as e: traceback.print_exc(); check(c + ": the run finished", False, str(e)); snap(c + "-error"); log("text on the screen:\n" + text()[:4000]); os.path.exists(H + "/cli.jsonl") and shutil.copy(H + "/cli.jsonl", "%s/%s-cli.jsonl" % (O, c)); sweep()
except Exception as e: traceback.print_exc(); check("the package part finished", False, str(e)); snap("error")
time.sleep(4); c = crashes(); check("no crash report of Halv", not c, c); sweep()
json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str)
print("\n%-34s %-5s %9s %7s %9s %7s %8s %9s %6s %5s %s" % ("case", "", "Stop seen", "delay", "Send-Stop", "window", "prompt", "interrupt", "pieces", "kept", "text / problems"))
for r in table: print("%-34s %-5s %9s %7s %9s %7s %8s %9s %6s %5s %s" % (r["label"], r["result"], *[r.get(k) for k in ("send_to_stop_shown", "real_delay", "send_to_stop", "read_window", "prompt_at_cli", "interrupt_at_cli", "pieces", "kept_pieces")], r.get("text_is_in")), r["problems"] or "")
for r in results: print({True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"])
sys.exit(1 if any(r["ok"] is False for r in results) or any(r["result"] != "PASS" for r in table) else 0)
