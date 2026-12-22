#!/usr/bin/env python3
"""cases.py <output folder> <app>: the notification cases on the packaged app. Adapted from the QA run of PR 419.
Every click under test is a pointer event on a banner that macOS drew. PASS and FAIL speak about Halv; ENV means the runner did not let the step happen."""
import base64, glob, json, os, re, shutil, subprocess as sp, sys, time, traceback, uuid
O, APP = sys.argv[1], sys.argv[2]; T = os.environ["RUNNER_TEMP"]; Q = os.path.dirname(os.path.abspath(__file__))
M, X = os.environ["M"], os.environ["X"]; NAME = "Halv QA 2879"; BUNDLE = "ai.halv.qa38nil2879"
H, D = "/tmp/qa-home", f"{T}/qa-drv"; EXE = f"{APP}/Contents/MacOS/halv"
HELP = open(f"{Q}/helpers.js").read().replace('return "ok";', "")
checks, case, S, shots = [], "setup", {}, 0

class Env(Exception): pass
def log(*a): print(f"[{time.strftime('%T')}]", *a, flush=True)
def out(*a, t=20):
    try: return sp.run(a, text=True, capture_output=True, timeout=t).stdout.strip()
    except sp.TimeoutExpired: return ""
def shot(label):
    global shots; shots += 1; f = f"{O}/{shots:02d}-{label}.png"; sp.run(["screencapture", "-x", f], timeout=20); return f
def check(what, ok, got=""):
    checks.append((case, what, "PASS" if ok else "FAIL", got)); log("PASS" if ok else "FAIL", case, "|", what, "|", json.dumps(got)[:600]); return ok
def env(what, got=""): checks.append((case, what, "ENV", got)); log("ENV", case, "|", what, "|", json.dumps(got)[:600])

def req(body, t=25):
    rid = "r" + uuid.uuid4().hex[:8]; body["id"] = rid; tmp = f"{D}/.{rid}"
    json.dump(body, open(tmp, "w")); os.rename(tmp, f"{D}/request.json"); end = time.time() + t
    while time.time() < end:
        if os.path.exists(f"{D}/{rid}.json"):
            r = json.load(open(f"{D}/{rid}.json"))
            if r["error"]: raise RuntimeError(r["error"][:500])
            return r["result"]
        time.sleep(0.05)
    try: os.remove(f"{D}/request.json")
    except FileNotFoundError: pass
    raise RuntimeError(f"no answer from the app: {str(body)[:120]}")
def js(code, t=25): return req({"js": f"if(!window.__qa){{ {HELP} }}\nconst qa=window.__qa;\n{code}"}, t)
def op(name): return req({"op": name})
def ui(): return js("""return {tabs:qa.all('.workspace-tab').map(x=>({key:x.dataset.workspaceTabKey,sel:x.getAttribute('aria-selected')==='true',title:(x.querySelector('.workspace-tab-title')||x).textContent.trim()})),
 panes:qa.all('section.terminal-pane').filter(p=>qa.visible(p)&&getComputedStyle(p).visibility!=='hidden').map(p=>({id:p.dataset.terminalSessionId,active:p.classList.contains('terminal-pane-active'),focus:p.contains(document.activeElement)})),
 clicks:window.__qaClicks||null,settings:!!document.querySelector('.settings-navigation'),focused:document.hasFocus(),dialogs:qa.dialogs()}""")
def pid(): return next((l.split()[0] for l in out("ps", "-axo", "pid=,comm=").splitlines() if l.split(None, 1)[1] == EXE), None)
def threads(): return len(out("ps", "-M", pid()).splitlines()) - 1
def front(): return out(X, "front")
def finder():
    for _ in range(4):
        sp.run(["open", "-a", "Finder"]); time.sleep(1)
        if front() == "Finder": return
    raise Env(f"Finder does not come to the front: {front()}")

# --- Notification Center, read from the accessibility tree
def tree(save=None):
    t = out(X, "nc", t=10)
    if save: open(f"{O}/{save}.nc.jsonl", "w").write(t)
    return [json.loads(l) for l in t.splitlines()]
text_of = lambda r: " ".join((r["title"], r["desc"], r["value"]))
mid = lambda r: (r["pos"][0] + r["size"][0] / 2, r["pos"][1] + r["size"][1] / 2)
def banner(text, rows=None):
    hits = [r for r in rows if text in text_of(r) and r["size"][0] > 0] if rows is not None else [r for r in tree() if text in text_of(r) and r["size"][0] > 0]
    whole = [r for r in hits if "NotificationCenterBanner" in r["subrole"] or "NotificationCenterAlert" in r["subrole"]]
    return (whole or sorted(hits, key=lambda r: r["size"][0] * r["size"][1]) or [None])[0]
def wait_banner(text, t=12):
    end = time.time() + t
    while time.time() < end:
        b = banner(text)
        if b: return b
        time.sleep(0.15)
def pointer(kind, x, y): return out(M, kind, f"{x:.0f}", f"{y:.0f}")
def click_banner(text, label, t=12):
    """Waits for the banner on the screen, takes a capture and clicks its centre with the pointer."""
    if not wait_banner(text, t): shot(label + "-no-banner"); tree(label + "-no-banner"); raise Env(f"the banner '{text}' did not show; delivered: {op('delivered')}")
    time.sleep(0.5); shot(label + "-banner"); b = banner(text)
    if not b: raise Env(f"the banner '{text}' left before the click")
    x, y = mid(b); before = front(); pointer("click", x, y); log(f"clicked '{b['desc'] or text_of(b)}' {b['subrole']} at {x:.0f},{y:.0f}; front before the click: {before}"); return time.time()
def away(): pointer("move", 300, 650)

# --- the panes
def send(n, *lines):
    with open(f"{H}/.qa/q-{n}", "a") as f: f.write("".join(l + "\n" for l in lines))
def blocked(n, msg): send(n, "state=working"); time.sleep(0.5); send(n, "state=blocked:kind=permission:msg=" + base64.b64encode(msg.encode()).decode())
def idle(): [send(n, "state=idle") for n in (1, 2, 3)]
def select(tab, pane=None):
    js(f"const t=qa.all('.workspace-tab').find(x=>x.dataset.workspaceTabKey==={json.dumps(tab)}); t.click(); await qa.sleep(700); return 1")
    if pane: js(f"const p=document.querySelector('section.terminal-pane[data-terminal-session-id=\"{pane}\"]'); p.dispatchEvent(new MouseEvent('mousedown',{{bubbles:true}})); await qa.sleep(300); return 1")
def settle(): away(); idle(); op("cleanup"); time.sleep(1.2)

def opened(n, before, label, t=8):
    """Checks that the last click opened pane n: event, window in front, conversation tab and exact pane."""
    end, s, w, want = time.time() + t, None, None, S["ids"][n]
    while time.time() < end:
        s, w = ui(), op("state"); sel = [x["key"] for x in s["tabs"] if x["sel"]]; act = [p["id"] for p in s["panes"] if p["active"]]
        if len(s["clicks"]) > before and w["visible"] and not w["mini"] and w["active"] and sel == [S["tab"][n]] and act == [want]: break
        time.sleep(0.2)
    time.sleep(0.6); shot(label + "-after"); f = front(); new = s["clicks"][before:]
    check(f"{label}: the click reached Halv once, for pane {n}", [c["id"] for c in new] == [want], {"events": new, "want": want})
    check(f"{label}: Halv is in front and its window is visible", f == NAME and w["visible"] and not w["mini"] and not w["hidden"], {"front": f, **w})
    check(f"{label}: the right conversation tab is open", sel == [S["tab"][n]], {"open": sel, "want": S["tab"][n]})
    check(f"{label}: the right pane is active", act == [want], {"active": act, "want": want, "keyboard focus": [p["id"] for p in s["panes"] if p["focus"]]})
def nclicks(): return len(ui()["clicks"])

def launch():
    fixture(); run_app(APP)
def fixture():
    shutil.rmtree(H, ignore_errors=True); os.makedirs(f"{H}/.qa/bin"); os.makedirs(f"{H}/Library"); os.makedirs(f"{H}/.gemini/antigravity-cli"); os.makedirs(D, exist_ok=True)
    for p in ("alpha-app", "beta-app"):
        r = f"{H}/repos/{p}"; os.makedirs(r); open(f"{r}/README.md", "w").write(f"# {p}\n")
        for a in (["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "init"]): sp.run(["git", "-C", r, *a], check=True)
    for c in ("agy", "claude"): shutil.copy(f"{Q}/{c}", f"{H}/.qa/bin/{c}"); os.chmod(f"{H}/.qa/bin/{c}", 0o755)
    # Placeholder sign-in markers, no real credential, so the app offers the fake CLI.
    for f, v in {".claude.json": '{"oauthAccount":{"emailAddress":"qa@halv-qa.invalid","organizationUuid":"00000000-0000-4000-8000-000000000000","organizationName":"QA fixture"}}', ".gemini/settings.json": '{"security":{"auth":{"selectedType":"oauth-personal"}}}', ".gemini/oauth_creds.json": '{"refresh_token":"qa-fixture-not-a-token"}', ".gemini/antigravity-cli/settings.json": "{}"}.items(): open(f"{H}/{f}", "w").write(v)
    for rc in (".zshenv", ".zprofile", ".zshrc", ".bash_profile", ".profile"): open(f"{H}/{rc}", "w").write(f'export PATH="{H}/.qa/bin:$PATH"\n')
def run_app(app):
    path = f"{H}/.qa/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    e = {"HOME": H, "CFFIXED_USER_HOME": H, "HALV_QA_DIR": D, "PATH": path, "SHELL": "/bin/zsh", "LANG": "en_US.UTF-8", "DYLD_INSERT_LIBRARIES": f"{T}/qad.dylib"}
    args = ["-AppleLanguages", "(en-US)", "-AppleLocale", "en_US"]
    sp.run(["open", "-n", *sum((["--env", f"{k}={v}"] for k, v in e.items()), []), "--stdout", f"{O}/halv.log", "--stderr", f"{O}/halv.log", app, "--args", *args], check=True)
    if not ready(30):
        log("no answer after 'open'; starting the executable directly"); shot("open-no-answer"); p = pid()
        if p: sp.run(["kill", p]); time.sleep(3)
        sp.Popen([EXE, *args], env={**{k: os.environ[k] for k in ("USER", "LOGNAME", "TMPDIR") if k in os.environ}, **e}, stdout=open(f"{O}/halv-direct.log", "w"), stderr=sp.STDOUT, start_new_session=True)
        if not ready(60): shot("no-answer"); raise Env("the observer does not answer")
def ready(t):
    end = time.time() + t
    while time.time() < end:
        try:
            r = req({"js": "return [document.readyState,!!window.__TAURI_INTERNALS__,document.body.innerText.length]"}, 4)
            if r[0] == "complete" and r[1] and r[2] > 50: log("the app answers", r, "pid", pid()); return True
        except (RuntimeError, ValueError): pass
        time.sleep(0.5)
    return False

def start_panes():
    launch(); time.sleep(3)
    log(js(f"const T=window.__TAURI_INTERNALS__,o=[]; for(const p of ['alpha-app','beta-app']) o.push(await T.invoke('project_add_local',{{path:'{H}/repos/'+p}}).then(r=>r.name).catch(e=>'ERR '+e)); localStorage.setItem('halv.connectGateDismissed','1'); setTimeout(()=>location.reload(),200); return o"))
    time.sleep(6); assert ready(30); shot("reloaded")
    log(js("""try{qa.click(/^No thanks$/)}catch{} await qa.sleep(800); try{qa.click(/skip the guide/)}catch{} await qa.sleep(1500);
      await qa.until(()=>qa.btn(/^I.ll start with my own question/),8000).catch(()=>0); try{qa.click(/^I.ll start with my own question/)}catch{} await qa.sleep(1200); if(qa.btn(/^Keep going without it$/)) qa.click(/^Keep going without it$/); await qa.sleep(500); return qa.buttons().slice(0,60)""", 40))
    js("""window.__qaClicks=[]; const T=window.__TAURI_INTERNALS__; await T.invoke('plugin:event|listen',{event:'terminal-notification-clicked',target:{kind:'Any'},handler:T.transformCallback(e=>window.__qaClicks.push({t:Date.now(),id:e.payload.sessionId}))}); return 1""")
    shot("start")
    js("await qa.until(()=>qa.btn(/^AAntigravityAgent/),20000); qa.click(/^AAntigravityAgent/); await qa.until(()=>qa.all('section.terminal-pane').length===1,20000); await qa.sleep(3000); return 1", 50)
    one = ui()["panes"][0]["id"]; shot("pane1")
    js("""const s=qa.all('summary').filter(qa.visible).find(x=>/^Split terminal right/.test(qa.name(x))); s.click(); await qa.sleep(600); const b=[...s.parentElement.querySelectorAll('[role=menuitem]')].find(x=>/^Antigravity/.test(x.textContent.trim())&&!x.disabled)||s.parentElement.querySelector('[role=menuitem]'); b.click();
      await qa.until(()=>qa.all('section.terminal-pane').length===2,20000); await qa.sleep(3000); return qa.name(b)""", 50)
    s = ui(); two = next(p["id"] for p in s["panes"] if p["id"] != one); a = next(t["key"] for t in s["tabs"] if t["sel"]); shot("pane2")
    js("qa.click(/^New tab$/); await qa.sleep(700); qa.click(/^AAntigravity$/); await qa.until(()=>qa.all('.workspace-tab').length===2,20000); await qa.sleep(3500); return 1", 50)
    s = ui(); three = next(p["id"] for p in s["panes"] if p["id"] not in (one, two)); b = next(t["key"] for t in s["tabs"] if t["sel"]); shot("pane3")
    S.update(ids={1: one, 2: two, 3: three}, tab={1: a, 2: a, 3: b}); log("panes", S, s["tabs"]); log("fake CLI:\n" + open(f"{H}/.qa/agy.log").read())
    assert a != b and all(os.path.exists(f"{H}/.qa/q-{n}") for n in (1, 2, 3)), "the three panes did not start as planned"

def allow():
    r = sp.run(["bash", "-c", f'. "{Q}/lib.sh"; allow_notifications "{NAME}"; e=$?; echo "$WHY"; exit $e'], env={**os.environ, "O": O}, text=True, capture_output=True, timeout=120); log(r.stdout.strip()); return r.returncode == 0
def syslog(since):
    t = out("log", "show", "--start", time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(since)), "--style", "compact", "--predicate", f'process == "usernoted" AND eventMessage CONTAINS "{BUNDLE}"', t=60)
    return [l[:330] for l in t.splitlines()[1:]]
def banner_shows(label):
    """One pane asks for approval behind Finder. True when macOS shows the Halv banner; answers the permission prompt first when it comes."""
    since = time.time(); finder(); blocked(1, f"warm-up {label}"); end = time.time() + 9; hit = None
    while time.time() < end and not hit: rows = tree(); hit = banner("Notifications may include", rows) or banner(f"warm-up {label}", rows)
    shot(f"warm-up-{label}"); tree(f"warm-up-{label}")
    if hit and "may include" in text_of(hit):
        check("macOS asks for the permission on the first banner", True); log("state while the prompt is open:", state()); allow()
        first = wait_banner(f"warm-up {label}", 6); d = op("delivered"); shot(f"warm-up-{label}-allowed")
        check("the banner that waited for the prompt is delivered after Allow", any(f"warm-up {label}" in x[1] for x in d), {"on screen": bool(first), "delivered": d})
        idle(); time.sleep(1.5); finder(); blocked(1, f"warm-up {label} again"); hit = wait_banner(f"warm-up {label} again")
    d = op("delivered"); log(f"{label}: banner:", bool(hit), "delivered:", d, "notifications.log:", notes()[-1:]); [log("  macOS:", l) for l in syslog(since)]; settle(); return bool(hit)
def settings(testid):
    r = js("""if(!document.querySelector('.settings-navigation')) qa.click(/^(Open )?Settings$/); await qa.sleep(1200); for(const c of [null,/^Preferences/,/^System/,/^Agent/]){ if(c){try{qa.click(c,document.querySelector('.settings-navigation'))}catch{} await qa.sleep(700);} const b=document.querySelector('[data-testid="notification-permission-notice"]'); if(b){b.scrollIntoView({block:'center'}); await qa.sleep(600); return [String(c),b.innerText,!!b.querySelector('[data-testid="%s"]')]} } return null""" % testid); log("notifications in Settings:", r); return r
def leave_settings(): js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); await qa.sleep(600); if(document.querySelector('.settings-navigation')) try{qa.click(/^Close( settings)?$/i)}catch{} await qa.sleep(500); return 1")
def invoke(cmd, args=None): return js(f"return await window.__TAURI_INTERNALS__.invoke({json.dumps(cmd)}, {json.dumps(args or {})})", 60)
def state(): return invoke("notification_permission_state")
def send_direct(body, title="Direct banner"): return invoke("terminal_notify", {"sessionId": "", "title": title, "body": body, "kind": "completion", "trace": "chat"})
def setup():
    start_panes(); check("a fresh install reads the state notDetermined", state() == "notDetermined", state())
    if not banner_shows("fresh"): check("a banner shows with a fresh permission", False); raise Env("no Halv banner")
    check("a banner shows with a fresh permission", True); check("the state is granted after Allow", state() == "granted", state()); time.sleep(4)
def notes():
    f = glob.glob(f"{H}/Library/Application Support/{BUNDLE}/logs/notifications.log") + glob.glob(f"{H}/**/notifications.log", recursive=True)
    return open(f[0]).read().splitlines() if f else []

def from_state(label, n, how):
    other = {1: 2, 2: 1}[n]; select(S["tab"][1], S["ids"][other]); select(S["tab"][3], S["ids"][3])
    if how != "background": op(how); time.sleep(1.2)
    finder(); w = op("state"); log("before", label, w); k = nclicks()
    if {"background": w["active"], "minimize": not w["mini"], "hide": not w["hidden"], "close": w["visible"]}[how]: raise Env(f"the window did not reach the state '{how}': {w}")
    blocked(n, f"case one {label} pane {n}"); click_banner(f"case one {label}", f"1-{label}"); opened(n, k, f"1-{label}"); settle()
def case1():
    for label, n, how in (("background", 1, "background"), ("minimized", 2, "minimize"), ("hidden", 1, "hide"), ("window-closed", 2, "close")):
        try: from_state(label, n, how)
        except (Env, RuntimeError) as e: env(label, str(e)); restore()
def restore(): sp.run(["open", "-b", BUNDLE]); time.sleep(2); settle()

def open_center(label):
    clock = (942, 12); pointer("click", *clock); time.sleep(2); shot(label + "-center"); return tree(label + "-center")
def close_center(): sp.run(["open", "-a", "Finder"]); pointer("click", 300, 650); time.sleep(1.2)
def expand(text, label):
    rows = open_center(label); b = banner(text, rows)
    for i in range(3):
        if b and 0 < mid(b)[1] < 740: return b
        top = next((r for r in rows if "Stack" in r["subrole"] and NAME in text_of(r)), None) or banner(NAME, rows)
        if not top: return None
        log("expanding the stack:", top["subrole"], top["desc"]); pointer("click", *mid(top)); time.sleep(1.5); shot(f"{label}-expanded{i}"); rows = tree(f"{label}-expanded{i}"); b = banner(text, rows)
    return b
def case2():
    select(S["tab"][1], S["ids"][2]); select(S["tab"][3], S["ids"][3]); finder(); k = nclicks()
    blocked(1, "case two OLD pane 1"); time.sleep(3); blocked(2, "case two NEWER pane 2"); wait_banner("NEWER"); away()
    end = time.time() + 25
    while time.time() < end and (banner("NEWER") or banner("OLD")): time.sleep(0.5)
    check("both banners left the screen and stay delivered", not banner("NEWER") and not banner("OLD") and len(op("delivered")) == 2, op("delivered"))
    shot("2-off-screen"); check("no click event before the click", nclicks() == k)
    b = expand("case two OLD", "2")
    if not b: raise Env("the old notification was not reachable in Notification Center")
    pointer("click", *mid(b)); log("clicked in Notification Center:", b["desc"], b["subrole"], mid(b)); opened(1, k, "2-old"); left = op("delivered")
    check("the newer notification is still delivered", any("NEWER" in x[1] for x in left), left); close_center(); settle()

def close_button(text, label):
    b = banner(text); pointer("move", *mid(b)); time.sleep(1); shot(label + "-hover"); rows = tree(label + "-hover"); b = banner(text, rows)
    if not b: return None
    x, y = b["pos"]; near = [r for r in rows if r["role"] == "AXButton" and r["size"][0] <= 40 and abs(r["pos"][0] - x) < 30 and abs(r["pos"][1] - y) < 30]
    return near[0] if near else None
def case3():
    select(S["tab"][1], S["ids"][2]); select(S["tab"][3], S["ids"][3]); finder(); k, was, th = nclicks(), ui(), threads()
    blocked(1, "case three on screen")
    if not wait_banner("case three on screen"): raise Env("no banner")
    waiting = threads(); c = close_button("case three on screen", "3-screen")
    if not c: raise Env("no close button on the banner")
    pointer("click", *mid(c)); log("clicked", c["desc"], "at", mid(c)); away(); time.sleep(6); quiet("3-screen", k, was, "case three on screen"); log("threads before, waiting, after:", th, waiting, threads()); settle()
    finder(); blocked(1, "case three in center"); wait_banner("case three in center"); away(); end = time.time() + 20
    while time.time() < end and banner("case three in center"): time.sleep(0.5)
    b = expand("case three in center", "3-center")
    if not b: env("clear in Notification Center: the notification was not reachable"); return
    c = close_button("case three in center", "3-center")
    if not c: env("clear in Notification Center: no close button"); close_center(); return
    pointer("click", *mid(c)); log("clicked", c["desc"], "at", mid(c)); time.sleep(6); quiet("3-center", k, was, "case three in center"); close_center(); settle()
def quiet(label, k, was, text):
    s, w, left = ui(), op("state"), op("delivered"); shot(label + "-after")
    if any(text in x[1] for x in left): env(f"{label}: the notification was not cleared", left)
    check(f"{label}: no click event", len(s["clicks"]) == k, s["clicks"][k:]); check(f"{label}: Halv stays in the background", front() != NAME and not w["active"], {"front": front(), **w})
    check(f"{label}: tab and pane do not change", (s["tabs"], [(p["id"], p["active"]) for p in s["panes"]]) == (was["tabs"], [(p["id"], p["active"]) for p in was["panes"]]))

def case4():
    select(S["tab"][1], S["ids"][2]); select(S["tab"][3], S["ids"][3]); finder(); k, th, logged, counts, i = nclicks(), threads(), len(notes()), [], 0
    for r in range(7):
        for n in (1, 2, 3):
            i += 1; blocked(n, f"case four number {i:02d}"); time.sleep(1.2)
            if i % 3 == 0: counts.append((i, len(op("delivered")), threads()))
    time.sleep(4); d = op("delivered"); texts = [x[1] for x in d]; shot("4-21-banners"); tree("4-21-banners"); log("delivered:", texts); log("(sent, delivered, threads):", counts, "threads at the start:", th)
    lines = len(notes()) - logged; check("Halv sent the 21 banners", lines == 21, lines)
    check("at most 16 stay delivered", 0 < len(d) <= 16 and max(c[1] for c in counts) <= 17, {"now": len(d), "during": counts})
    check("the oldest are gone and the newest is there", not any(f"number {j:02d}" in t for j in (1, 2, 3) for t in texts) and any("number 21" in t for t in texts), texts)
    check("no click event so far", nclicks() == k); blocked(1, "case four LAST pane 1"); click_banner("case four LAST", "4-last"); opened(1, k, "4-last")
    # The oldest banner that is left must still answer too.
    finder(); select(S["tab"][3], S["ids"][3]); left = op("delivered"); log("left:", [x[1] for x in left]); settle()

def case5():
    select(S["tab"][3], S["ids"][3]); k = nclicks()
    where = settings("notification-permission-test")
    shot("5-settings")
    if not where or not where[2]: raise Env("the test button was not found in Settings")
    was = ui(); js("""document.querySelector('[data-testid="notification-permission-test"]').click(); return 1"""); finder()
    click_banner("Halv test notification", "5-test", 15); time.sleep(3); shot("5-test-after"); s, w = ui(), op("state")
    check("Halv is in front and its window is visible", front() == NAME and w["visible"] and w["active"], {"front": front(), **w})
    check("no pane event", len(s["clicks"]) == k, s["clicks"][k:]); check("Settings stays open and the tab does not change", s["settings"] and s["tabs"] == was["tabs"], {"settings": s["settings"], "tabs": s["tabs"]})
    leave_settings(); settle()

def case6():
    if ui()["settings"]: log("Settings is still open")
    select(S["tab"][3], S["ids"][3]); finder()
    for n in (1, 2, 3): blocked(n, f"case six pane {n}"); time.sleep(1.5)
    time.sleep(2); d = op("delivered"); check("three banners wait", len(d) == 3, d); p, th = pid(), threads(); sp.run(["open", "-b", BUNDLE]); time.sleep(2); f = front(); shot("6-before-quit")
    if f != NAME: raise Env(f"Halv is not in front: {f}")
    t = time.time(); out(M, "cmd", "12"); gone = None
    while time.time() - t < 25:
        if not pid(): gone = round(time.time() - t, 2); break
        if 4 < time.time() - t < 4.4:
            shot("6-still-running"); 
            try: log("dialogs:", ui()["dialogs"])
            except RuntimeError as e: log(e)
        time.sleep(0.1)
    if gone is None: sp.run(["sample", p, "2", "-file", f"{O}/6-sample.txt"], timeout=40, capture_output=True)
    time.sleep(2); shot("6-after-quit"); check("Command-Q ends Halv", gone is not None, {"seconds": gone, "threads before": th})
    crash = [f for d in (os.path.expanduser("~/Library/Logs/DiagnosticReports"), "/Library/Logs/DiagnosticReports", f"{H}/Library/Logs/DiagnosticReports") for f in glob.glob(d + "/*") if "halv" in f.lower()]
    check("no crash report", not crash, crash); left = [l for l in out("ps", "-axo", "pid=,etime=,command=").splitlines() if APP in l]; log("left:", left); check("no main process is left", not [l for l in left if EXE + " " in l + " "], left)
    log("banners after quit:", [text_of(r) for r in tree("6-after-quit") if NAME in text_of(r)][:6])

def case7():
    """Reopens the app that case 6 quit, with the permission that macOS already stores."""
    run_app(APP); time.sleep(3); check("the reopened app reads granted", state() == "granted", state()); finder()
    send_direct("after reopening"); hit = wait_banner("after reopening"); shot("7-reopened"); check("a banner shows after reopening", bool(hit), op("delivered"))
    if hit:
        click_banner("after reopening", "7-chat"); time.sleep(2); w = op("state"); check("a click on a chat banner brings Halv forward", front() == NAME and w["active"], {"front": front(), **w})
    op("cleanup"); time.sleep(1); sp.run(["open", "-b", BUNDLE]); time.sleep(1.5); f = front(); send_direct("while in front"); time.sleep(3); shot("7-front")
    check("no banner shows while Halv is in front", f == NAME and not banner("while in front"), {"front": f}); d = op("delivered"); check("Notification Center still keeps it", any("while in front" in x[1] for x in d), d); op("cleanup")
    p = pid(); sp.run(["kill", p]); time.sleep(4)
def case8():
    """The same app with another bundle identifier, so macOS asks again. The answer is Don't Allow."""
    global EXE
    denied = f"{T}/denied/Halv QA 2879.app"; os.makedirs(os.path.dirname(denied)); sp.run(["ditto", APP, denied], check=True)
    sp.run(["/usr/libexec/PlistBuddy", "-c", "Set :CFBundleIdentifier ai.halv.qa38nil2879.denied", f"{denied}/Contents/Info.plist"], check=True); sp.run(["codesign", "--force", "--deep", "--sign", "-", denied], check=True)
    EXE = f"{denied}/Contents/MacOS/halv"; fixture(); run_app(denied); time.sleep(3); check("another identifier starts at notDetermined", state() == "notDetermined", state()); finder(); send_direct("never allowed"); time.sleep(3); shot("8-prompt")
    r = sp.run(["bash", "-c", f'. "{Q}/lib.sh"; allow_notifications "{NAME}" "Don’t Allow"; echo "$WHY"'], env={**os.environ, "O": O}, text=True, capture_output=True, timeout=120); log(r.stdout.strip()); time.sleep(2); got = state()
    if got == "notDetermined": raise Env("Don't Allow was not reachable")
    check("the state is denied after Don't Allow", got == "denied", got); send_direct("after the denial"); time.sleep(3); shot("8-denied"); d = op("delivered")
    check("no banner is sent after a denial", not d and not banner("after the denial"), d); check("the log names the denial", any("os=denied" in l for l in notes()), notes()[-3:]); sp.run(["kill", pid()])

ok = False
try: setup(); ok = True
except BaseException as e: 
    traceback.print_exc(); shot("setup-error"); env("setup", str(e)[:600])
    try: log("buttons:", js("return qa.buttons()"), "text:", js("return document.body.innerText.slice(0,3000)"), ui())
    except Exception as x: log(x)
if ok:
    for case, f in (("1", case1), ("2", case2), ("3", case3), ("4", case4), ("5", case5), ("6", case6), ("7", case7), ("8", case8)):
        log("===== case", case)
        try: f()
        except Env as e: env("stopped", str(e)[:800])
        except Exception as e: traceback.print_exc(); env("stopped by a script error", str(e)[:600])
        if case < "6":
            try: shot(f"{case}-end"); restore()
            except Exception as e: log("restore:", e)
case = "log"; mixed = [l[:300] for l in out("log", "show", "--last", "28m", "--style", "compact", "--predicate", 'eventMessage CONTAINS[c] "mix modern"', t=90).splitlines()[1:] if "log show" not in l]
check("macOS never refused Halv for mixing the two APIs", not mixed, mixed[:4])
open(f"{O}/notifications.log", "w").write("\n".join(notes())); json.dump([dict(zip(("case", "check", "result", "got"), c)) for c in checks], open(f"{O}/results.json", "w"), indent=1)
print("\nSUMMARY"); [print(f"  {c[2]:4} {c[0]} {c[1]}") for c in checks]
bad = [c for c in checks if c[2] != "PASS"]; print(f"RESULT: {len(checks) - len(bad)} pass, {sum(c[2] == 'FAIL' for c in bad)} fail, {sum(c[2] == 'ENV' for c in bad)} blocked by the runner"); sys.exit(1 if bad else 0)
