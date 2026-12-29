#!/usr/bin/env python3
"""stop.py <out> <Halv.app>: early Stop of PR #467 on macOS, in the app built from the tested commit. The app is not changed. Input is real pointer and key
events, output is the accessibility tree, the screen, the log of the fake CLI and a read of the SQLite file."""
import glob, json, os, re, shutil, sqlite3, subprocess as sp, sys, time, traceback
O, DMG = sys.argv[1:3]; CASE = "early stop"; ONLY = os.environ.get("ONLY", "")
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


def put(app):
    shutil.rmtree(APP, ignore_errors=True); c, out = cmd("ditto", app, APP, t=180); assert c == 0, out; cmd("xattr", "-dr", "com.apple.quarantine", APP)
    info("installed", {"commit": os.environ["HEAD_UNDER_TEST"], "version": cmd("/usr/libexec/PlistBuddy", "-c", "Print :CFBundleShortVersionString", APP + "/Contents/Info.plist")[1], "system": cmd("sw_vers", "-productVersion")[1]})


def profile(cli):
    sweep(); shutil.rmtree(H, ignore_errors=True)
    for d in ("Library/Application Support", "tmp", ".qa/bin", "alpha"): os.makedirs(H + "/" + d)
    shutil.copy(os.path.dirname(Q) + "/qa/fake.py", H + "/.qa/bin/" + cli); os.chmod(H + "/.qa/bin/" + cli, 0o755)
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
    # Asks WebKit to copy the page console to the system log. The app is not changed.
    cmd("env", "HOME=" + H, "CFFIXED_USER_HOME=" + H, "defaults", "write", "-g", "WebKitDebugLogsPageMessagesToSystemConsoleEnabled", "-bool", "YES")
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
    q = [next((x["value"] for x in t if x["role"] == "AXStaticText" and x["value"].lower() not in ("queued", "edit", "×") and abs(x["y"] + x["h"] / 2 - r["y"] - r["h"] / 2) < 8 and (b or {"x": 5})["x"] - 5 <= x["x"] < r["x"]), "?") for r in sorted(rows, key=lambda r: r["y"])]
    return {"queue": q, "box": (b or {}).get("value"), "held": "the queue waits until you send again" in text(t).lower(), "running": bool(find("AXButton", "^Stop response$", t))}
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
NAMES = {k: v for k, v in (("claude", "Claude Code"), ("codex", "Codex")) if k in os.environ.get("QA_CLI", "claude,codex")}; DELAYS = (0, 60, 150); table = []
def events(tok=None):
    out = [json.loads(l) for l in open(H + "/cli.jsonl").read().splitlines() if l.strip()]
    return [e for e in out if tok is None or e.get("token") == tok]
def history(cid): return [dict(role=r, content=c, error=bool(e)) for r, c, e in db("select role,content,error from messages where conversation_id=? order by rowid", cid)] if cid else []
def convs(tok): return [r[0] for r in db("select distinct c.id from conversations c left join messages m on m.conversation_id=c.id where c.draft like ? or c.title like ? or m.content like ?", *["%" + tok + "%"] * 3)]
def empty_convs(): return [r[0] for r in db("select c.id from conversations c where coalesce(c.draft,'')='' and not exists (select 1 from messages m where m.conversation_id=c.id)")]
def button(t): return next((n for r in t if r["role"] == "AXButton" for n in names(r) if n in ("Send message", "Stop response", "Queue message after the current response", "Steer the current response")), None)
def chips(t): return sorted({n for r in t if r["role"] in ("AXButton", "AXImage") for n in names(r) if re.search(r"\.png$", n)})
def dismiss():
    if find("AXButton", "^Keep going without it$"): press("AXButton", "^Keep going without it$", 3)
def paste(png):
    c, out = cmd("osascript", "-e", 'set the clipboard to (read (POSIX file "%s") as «class PNGf»)' % png); pointer("click", box()); key(9, "cmd"); time.sleep(2)
    if chips(tree()): return "pasteboard"
    log("paste gave no chip", c, out); press("AXButton", "^Attach PNG", 5); time.sleep(2); key(KG, "cmd,shift"); time.sleep(1.5); qax("text", png); time.sleep(1); key(RETURN); time.sleep(1.5)
    if not press("AXButton", "^(Open|Choose|Upload)$", 4): key(RETURN)
    time.sleep(2); return "file panel"
def refs(t): return sorted({n for r in t if r["role"] == "AXButton" for n in names(r) if n.startswith("Remove Hello")})
def refer():
    fill("@Hello"); time.sleep(1.5); key(RETURN); wait(lambda: refs(tree()), 10, "reference chip"); time.sleep(.5)
def answered(tok, t): return wait(lambda: any(e["ev"] == "completed" for e in events(tok)) and any(h["role"] == "assistant" and "END-" + tok in h["content"] for c in convs(tok) for h in history(c)), t, "whole answer to " + tok)


def one(cli, kind, ms, attach=False, again=""):
    """One row: Send, Stop <ms> after Stop shows, 9 s of watching, then the next Send of the user."""
    base = "qa3848%s%s%04d%s%s" % (cli[1], kind[0], ms, "a" if attach else "", again.lower()); slow, fast, seed = base + "s", base + "f", base + "p"; label = "%s %s %d ms%s%s" % (NAMES[cli], kind, ms, " + reference" if attach else "", " (%s)" % again if again else "")
    log("=====", label); row = dict(cli=cli, kind=kind, offset=ms, attach=attach, label=label, problems=[]); bad = row["problems"].append
    open_item("Text conversation"); wait(box, 20, "composer"); dismiss()
    if kind == "ongoing":
        send("First message " + seed); answered(seed, 40); wait(lambda: button(tree()) == "Send message", 20, "idle composer"); time.sleep(1.5); dismiss()
    prompt = "Write the report " + slow
    if attach: refer()
    fill(prompt); time.sleep(1.2)
    if attach: row["chips_before"] = chips(tree()) + refs(tree()); assert row["chips_before"], "the composer took no reference"; pointer("click", box())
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
    row["composer"] = b; row["button"] = button(t); row["chips"] = chips(t) + refs(t); row["conversations"] = [dict(id=i, draft=(db("select draft from conversations where id=?", i) or [[None]])[0][0], messages=history(i)) for i in ids]
    row["new_empty"] = [x for x in empty_convs() if x not in empties]; h = [m for x in row["conversations"] for m in x["messages"]]; shown = text(t)
    kept = [m for m in h if m["role"] == "assistant" and slow in m["content"]]; row["kept_pieces"] = max([len(re.findall(r"piece \d+\.", m["content"])) for m in kept] or [0]); in_history = sum(m["role"] == "user" and slow in m["content"] for m in h)
    row["text_is_in"] = [n for n, v in (("composer", slow in b), ("history", in_history)) if v]
    if k.get("pointer_in_button") is False: row["note"] = "Stop had moved or resized under the pointer"
    if row["cli_end"] == "completed" or "END-" + slow in shown: bad("the answer went on to its end after Stop")
    if row["button"] != "Send message": bad("the composer is not idle 9 s after Stop: %s" % row["button"])
    if not row["text_is_in"]: bad("the text is neither in the composer nor in the history")
    if in_history > 1: bad("the message is in the history %d times" % in_history)
    if row["new_empty"]: bad("an empty conversation is left")
    if row["prompt_at_cli"] is not None and slow in b: bad("the CLI got the prompt and the text is also in the composer")
    if row["prompt_at_cli"] is None and in_history: bad("the prompt never reached the CLI and the message is in the history")
    if row["prompt_at_cli"] is None and b != prompt: bad("the prompt never reached the CLI and is not back in the composer")
    if row["prompt_at_cli"] is not None and row["prompt_at_cli"] > 1500: bad("the stopped prompt was sent later")
    if attach and b == prompt and row["chips"] != row["chips_before"]: bad("the text came back without the image or the reference")
    if row["pieces"] and not row["kept_pieces"]: bad("the partial answer was not saved")
    if row["pieces"] and "%s piece 1." % slow not in shown: bad("the partial answer is not on the screen")
    back = ""
    if not row["text_is_in"]:
        try: [(pointer("click", find("AXRow", x)), time.sleep(2)) for x in ("^Hello", seed)]; back = (box() or {}).get("value") or ""; snap(base + "-2b-other-tab-and-back")
        except Exception as e: row["switch_error"] = str(e)
        row["composer_after_switch"] = back
    # The next Send: the text that came back as it is, or a new message.
    nxt = slow if b == prompt else fast; row["next"] = "the same text" if nxt == slow else "a new message"; seen0 = len([e for e in ev if e["ev"] == "prompt"])
    if nxt == slow: pointer("click", box()); key(RETURN)
    else: send("Next message " + fast, clear=bool(b or back))
    try: answered(nxt, 30)
    except AssertionError as e: bad("next Send: %s" % e)
    time.sleep(1.5); t = snap(base + "-3-next"); hs = [m for i in convs(base) for m in history(i)]; full = [m for m in hs if m["role"] == "assistant" and "END-" + nxt in m["content"]]; want = 30 if nxt == slow else 4
    row["next_pieces"] = len(re.findall(re.escape(nxt) + r" piece \d+\.", full[0]["content"])) if full else 0; row["next_on_screen"] = "END-" + nxt in text(t)
    if row["next_pieces"] != want: bad("next Send: %d of %d pieces saved" % (row["next_pieces"], want))
    if not row["next_on_screen"]: bad("next Send: the end of the answer is not on the screen")
    if attach and nxt == slow:
        last = [e for e in events(slow) if e["ev"] == "prompt"][-1:]; row["sent_with"] = [(e["images"], e["quoted"]) for e in last]
        if row["sent_with"] != [(0, True)]: bad("sent again without the reference: %s" % row["sent_with"])
    got = [e["token"] for e in events() if e["ev"] == "prompt" and e["token"] in (slow, fast, seed)]; row["prompts"] = got; count = got.count(slow)
    if count > (1 if nxt == fast or not seen0 else 2) or got.count(nxt) - (seen0 if nxt == slow else 0) != 1: bad("a prompt reached the CLI more than once: %s" % got)
    row["messages_at_end"] = hs; row["drafts_at_end"] = [state(i)["draft"] for i in convs(base)]; row["errors"] = [m["content"][:300] for m in hs if m["error"]]; row["result"] = "FAIL" if row["problems"] else "PASS"; return row


def places(tok):
    """Each place that has the message now, and how many times."""
    t = tree(); u = ui(); like = "%" + tok + "%"
    return {"composer": (u["box"] or "").count(tok), "queue_ui": sum(tok in x for x in u["queue"]), "queue_db": sum(tok in x["text"] for q in db("select queue from held_queues") for x in json.loads(q[0])),
            "history": db("select count(*) from messages where role='user' and content like ?", like)[0][0], "draft_db": db("select count(*) from conversations where draft like ?", like)[0][0], "cli": sum(e["ev"] == "prompt" for e in events(tok))}, u
def busy():
    """Holds the write lock of SQLite: the Stop then comes before the prompt for sure."""
    c = sqlite3.connect(DB, timeout=20, isolation_level=None); c.execute("begin immediate"); return c
def free(c): c.execute("rollback"); c.close()
def seed_conversation(tok): open_item("Text conversation"); wait(box, 20, "composer"); send("First message " + tok); answered(tok, 40); wait(lambda: button(tree()) == "Send message", 20, "idle composer"); time.sleep(1.5)


def typed_after_send(cli, kind):
    n = "%s: typed after Send, %s, Escape, busy disk" % (NAMES[cli], kind); b = "qa3848%st%s" % (cli[1], kind[0]); s, late = b + "s", b + "latep"
    if kind == "ongoing": seed_conversation(b + "p")
    else: open_item("Text conversation"); wait(box, 20, "composer")
    fill("Write the report " + s); time.sleep(.8); front(); c = busy()
    try: qax("key", RETURN, ""); qax("text", "later " + late); time.sleep(.3); qax("key", ESC, ""); time.sleep(.5)
    finally: free(c)
    time.sleep(6); snap(b + "-after-escape"); w, u = places(s); wl, _ = places(late)
    check(n + ": the new text stays in the composer", u["box"] == "later " + late and wl["cli"] == 0, u)
    check(n + ": the stopped message waits once at the head of the queue", w["queue_ui"] == w["queue_db"] == 1 and s in u["queue"][0] and not w["composer"] and not w["history"] and not w["cli"], w)
    pointer("click", box()); key(RETURN)
    try: answered(late, 40); answered(s, 40)
    except AssertionError as e: log(e)
    time.sleep(3); w, u = places(s); wl, _ = places(late); snap(b + "-next"); check(n + ": the next Send delivers each message once", all(x["cli"] == 1 and x["history"] == 1 and not x["queue_db"] for x in (w, wl)) and not u["box"], {"stopped": w, "typed": wl})


def back_then_end(cli, how):
    n = "%s: back in the composer, then %s" % (NAMES[cli], how); s = "qa3848%sr%ss" % (cli[1], how[0].lower()); text_ = "Write the report " + s; open_item("Text conversation"); wait(box, 20, "composer"); fill(text_); time.sleep(1); front(); c = busy()
    try: k = cmd(BIN + "/stopclick", str(pid()), "60", "400", t=40)[1]; log("stopclick", k)
    finally: free(c)
    time.sleep(6); w, u = places(s); snap(s + "-back"); check(n + ": busy disk, the text is back once", u["box"] == text_ and w["composer"] == 1 and not (w["history"] or w["queue_db"] or w["cli"]), w)
    if how == "SIGKILL": kill9()
    else: quit_()
    start("start again"); wait(lambda: box() or (press("AXButton", "I.ll start with my own question", 2) and None), 60, "composer"); time.sleep(4); w, u = places(s); snap(s + "-reopened")
    check(n + ": still there once, and nothing is sent", u["box"] == text_ and w["draft_db"] == 1 and not (w["history"] or w["queue_db"] or w["cli"]), {"where": w, "ui": u}); fill("", clear=True); time.sleep(1.5)


def restarted(tok):
    """An ongoing conversation after the app opened again. In a live session Enter steers the running turn, and the queue is not used."""
    seed_conversation(tok); quit_(); start("start again"); wait(lambda: box() or (press("AXButton", "I.ll start with my own question", 2) and None), 60, "composer"); time.sleep(4)
def run_and_queue(kind, b, qs):
    """The first message runs and the others wait in the queue. Once the app lists the live session, Enter steers, so they are typed
    at once, with no read of the screen between them. If one was steered, the setup starts again in another conversation."""
    for again in ("", "v", "w"):
        m, now_ = b + again + "al", [b + again + q for q in qs]
        if kind == "ongoing": restarted(b + again + "p")
        else: open_item("Text conversation"); wait(box, 20, "composer")
        send("Write the report " + m); wait(lambda: sum(e["ev"] == "piece" for e in events(m)) > 1, 30, "first words", .05)
        for q in now_: qax("text", "queued " + q); time.sleep(.15); key(RETURN)
        time.sleep(.8); u = ui(); log("queue:", u)
        if len(u["queue"]) == len(now_) and all(q in x for q, x in zip(now_, u["queue"])) and not u["box"]: return [m, *now_]
        snap(b + again + "-setup-again"); log("the setup did not queue the messages, CLI prompts:", [e["token"] for e in events() if e["ev"] == "prompt"][-4:])
        for _ in range(4): key(ESC); time.sleep(1)
        fill("", clear=True)
    raise AssertionError("driver: the messages did not enter the queue in 3 tries")


def queue_case(cli, kind, ms, how):
    """The first message runs, two wait. It is stopped, and the next one again when it leaves the queue."""
    n = "%s: %s, queue message, Stop at %d ms, then %s" % (NAMES[cli], kind, ms, how); b = "qa3848%sq%s%d%s" % (cli[1], kind[0], ms, how[0].lower()); nxt = b + "dp"
    m, q1, q2 = run_and_queue(kind, b, ("bs", "cp")); snap(b + "-queue"); front()
    c, out = cmd(BIN + "/stopclick", str(pid()), str(ms), "3000", "queue", t=40); log("stopclick", c, out); assert '"stop"' in out, "the second Stop was not pressed"
    time.sleep(6); wm, _ = places(m); w, u = places(q1); w2, _ = places(q2); snap(b + "-stopped"); back = w["composer"] + max(w["queue_ui"], w["queue_db"]); d = {"first": wm, "stopped": w, "waiting": w2, "ui": u}
    check(n + ": the first message stays in the history only", wm["history"] == wm["cli"] == 1 and not wm["composer"] and not wm["queue_db"], wm)
    check(n + ": the stopped queue message is in one place", (back, w["history"], w["cli"]) in ((1, 0, 0), (0, 1, 1)), d)
    if back: check(n + ": it came back to the head of the held queue", w["queue_db"] == w["queue_ui"] == 1 and q1 in u["queue"][0] and w2["queue_db"] == 1 and w2["cli"] == 0, u)
    else: info(n + ": the CLI had the queue message already")
    sent = sum(e["ev"] == "prompt" for e in events()); kill9() if how == "SIGKILL" else quit_(); start("start again"); wait(lambda: box() or (press("AXButton", "I.ll start with my own question", 2) and None), 60, "composer"); time.sleep(4); w1, u = places(q1); w3, _ = places(q2); snap(b + "-reopened"); same = ("queue_db", "history", "cli")
    check(n + ": the same places after the app opens again, and nothing is sent", all(w1[k] == w[k] and w3[k] == w2[k] for k in same) and sum(e["ev"] == "prompt" for e in events()) == sent, {"stopped": w1, "waiting": w3, "ui": u})
    if back: check(n + ": the reopened app shows it once", w1["queue_ui"] + w1["composer"] == 1, u)
    send("go on " + nxt, clear=bool(u["box"]))
    try: [answered(x, 60) for x in (nxt, q2)]
    except AssertionError as e: log(e)
    time.sleep(3); f = {x: places(x)[0] for x in (q1, q2, nxt)}; snap(b + "-next")
    check(n + ": after the next Send each message reached the CLI once", all(v["cli"] == v["history"] == 1 and not v["queue_db"] for v in f.values()), {"order": [e["token"] for e in events() if e["ev"] == "prompt" and e["token"] in f], "places": f})


def after_prompt(cli):
    n = NAMES[cli] + ": Stop after the prompt"; b = "qa3848%se" % cli[1]; m, q = run_and_queue("new", b, ("queuep",)); key(ESC)
    try: answered(q, 40)
    except AssertionError as e: log(e)
    time.sleep(2); w, u = places(m); wq, _ = places(q); snap(b); part = [h["content"] for i in convs(m) for h in history(i) if h["role"] == "assistant" and m in h["content"]]
    check(n + ": the message and the partial answer stay in the history", w["history"] == 1 and w["cli"] == 1 and not w["composer"] and not w["queue_db"] and len(part) == 1 and "END-" not in part[0], {"where": w, "partial": part})
    check(n + ": the queue goes on once", wq["cli"] == 1 and wq["history"] == 1 and not wq["queue_db"], wq)


def more(cli):
    for fn, *a in ((typed_after_send, "new"), (typed_after_send, "ongoing"), (after_prompt,), (back_then_end, "quit"), (back_then_end, "SIGKILL"), (queue_case, "new", 0, "quit"), (queue_case, "new", 60, "SIGKILL"), (queue_case, "ongoing", 0, "SIGKILL"), (queue_case, "ongoing", 60, "quit")):
        if ONLY and not {"more", fn.__name__} & set(ONLY.split(",")): continue
        try: log("=====", fn.__name__, *a); fn(cli, *a)
        except Exception as e:
            traceback.print_exc(); check("%s: %s %s finished" % (NAMES[cli], fn.__name__, a), False, str(e)); snap(fn.__name__ + "-error")
            if not pid(): start("start after an error"); wait(box, 60, "composer")


def run(cli):
    plan = [(k, d, False) for k in ("new", "ongoing") for d in DELAYS] + [(k, d, True) for k in ("new", "ongoing") for d in (0, 60)]
    if ONLY: plan = [p for p in plan if "%s-%d%s" % (p[0], p[1], "-reference" if p[2] else "") in ONLY.split(",")]
    profile(cli); start(); onboard(); open_item("Text conversation"); wait(box, 30, "composer"); time.sleep(2); t = snap(cli + "-composer"); info(cli + ": model shown", [n for r in t if r["role"] == "AXPopUpButton" for n in names(r)])
    warm = "qa3848%swarmp" % cli[1]; send("Hello " + warm); answered(warm, 60); time.sleep(3); dismiss(); snap(cli + "-warm-up"); check(cli + ": the first Send gets its whole answer", True)
    for rep, kind, ms, attach in [("" if n == 0 else "BCDEF"[n - 1], *p) for n in range(int(os.environ.get("REPEAT", "1"))) for p in plan]:
        for again in (rep, rep + "Q"):
            try: row = one(cli, kind, ms, attach, again)
            except Exception as e: traceback.print_exc(); row = dict(cli=cli, kind=kind, offset=ms, attach=attach, label="%s %s %d" % (cli, kind, ms), problems=["driver: %s" % e], result="GAP"); snap("%s-%s-%d-error" % (cli, kind, ms))
            table.append(row); json.dump(table, open(O + "/cases.json", "w"), indent=1, ensure_ascii=False)
            log("ROW", row["result"], row["label"], json.dumps({k: v for k, v in row.items() if k not in ("conversations", "messages_at_end", "click", "label", "result")}, ensure_ascii=False))
            if not pid(): check(row["label"] + ": the app is still running", False); start("start after the end of the app"); wait(box, 60, "composer")
            if row["result"] != "GAP": break
            for _ in range(2): key(ESC)
            wait(lambda: button(tree()) != "Stop response", 20, "idle composer")
    more(cli)
    check(cli + ": integrity_check", db("pragma integrity_check") == [("ok",)]); shutil.copy(H + "/cli.jsonl", "%s/%s-cli.jsonl" % (O, cli)); alive(cli); quit_()



def main(run=run):
    os.makedirs(O, exist_ok=True)
    try:
        put(DMG); cmd("sips", "-s", "format", "png", "-Z", "64", "/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericFolderIcon.icns", "--out", O + "/qa-image.png")
        for c in NAMES:
            try: run(c)
            except Exception as e: traceback.print_exc(); check(c + ": the run finished", False, str(e)); snap(c + "-error"); log("text on the screen:\n" + text()[:4000]); os.path.exists(H + "/cli.jsonl") and shutil.copy(H + "/cli.jsonl", "%s/%s-cli.jsonl" % (O, c)); sweep()
    except Exception as e: traceback.print_exc(); check("the install finished", False, str(e)); snap("error")
    time.sleep(4); c = crashes(); check("no crash report of Halv", not c, c); sweep()
    json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str)
    print("\n%-34s %-5s %9s %7s %9s %7s %8s %9s %6s %5s %s" % ("case", "", "Stop seen", "delay", "Send-Stop", "window", "prompt", "interrupt", "pieces", "kept", "text / problems"))
    for r in table: print("%-34s %-5s %9s %7s %9s %7s %8s %9s %6s %5s %s" % (r["label"], r["result"], *[r.get(k) for k in ("send_to_stop_shown", "real_delay", "send_to_stop", "read_window", "prompt_at_cli", "interrupt_at_cli", "pieces", "kept_pieces")], r.get("text_is_in")), r["problems"] or "")
    for r in results: print({True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"])
    sys.exit(1 if any(r["ok"] is False for r in results) or any(r["result"] != "PASS" for r in table) else 0)


if __name__ == "__main__": main()
