"""QA helpers: drive the real Halv app through WebKitWebDriver on Xvfb."""
import base64, json, os, re, shutil, signal, sqlite3, subprocess, time, urllib.error, urllib.request, uuid

SRC = os.environ["QA_BUILDS"]            # <SRC>/head.deb, old.deb, head.AppImage and old.AppImage: the packages as published
PKG = os.environ.get("QA_PKG", "deb")
BIN = "/usr/bin/halv" if PKG == "deb" else "/tmp/qa-app/Halv.AppImage"   # one install place, so an update replaces the app in it
EXE = r"/usr/bin/halv" if PKG == "deb" else r"/tmp/\.mount_[^/]+/usr/bin/halv"
DEFAULT = os.environ.get("QA_BUILD", "head")
QA = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ["QA_OUT"]
PORT = 4444
KEY = "element-6066-11e4-a52e-4f735466cecf"
LS = {"halv.connectGateDismissed": "1", "halv.welcomeSeen": "1", "halv.consentBannerShown": "1",
      "halv.cloudInfoSeen": "1", "halv.importSessions.offered.v1": "1", "halv.guidedFirstTask": "dismissed"}


def say(*a):
    line = time.strftime("%H:%M:%S ") + " ".join(str(x) for x in a)
    print(line, flush=True)
    with open(os.path.join(OUT, "driver.log"), "a") as f:
        f.write(line + "\n")


def install(version):
    """The package itself: dpkg replaces the installed one, or the AppImage file is replaced."""
    f = "%s/%s.%s" % (SRC, version, "deb" if PKG == "deb" else "AppImage")
    if PKG == "deb":
        want = subprocess.run(["dpkg-deb", "-f", f, "Version"], capture_output=True, text=True, check=True).stdout.strip()
        have = subprocess.run(["dpkg-query", "-W", "-f", "${Version}", "halv"], capture_output=True, text=True).stdout.strip()
        if have != want:
            r = subprocess.run(["sudo", "dpkg", "-i", f], capture_output=True, text=True)
            say("dpkg", have, "->", want, "exit", r.returncode, r.stdout[-300:], r.stderr[-300:]); r.check_returncode()
    else:
        os.makedirs("/tmp/qa-app", exist_ok=True); shutil.copy(f, BIN + ".new"); os.chmod(BIN + ".new", 0o755); os.replace(BIN + ".new", BIN)
    say("installed package", version, PKG)


def sweep():
    """End every process of the test app and its fixtures."""
    for p in ("/usr/bin/halv", "/usr/lib/Halv/", "/tmp/qa-app/", "/tmp/.mount_", "WebKitWebDriver", "/.qa/bin/"): subprocess.run(["pkill", "-9", "-f", p])
    time.sleep(1)


class App:
    def __init__(self, name):
        self.name = name
        self.home = "/tmp/h409/" + name
        self.data = self.home + "/.local/share/ai.halv.app"
        self.db_path = self.data + "/halv.sqlite3"
        self.out = os.path.join(OUT, name)
        os.makedirs(self.out, exist_ok=True)
        self.drv = None
        self.sid = None
        self.shots = 0

    def fresh(self):
        shutil.rmtree(self.home, ignore_errors=True)
        b = self.home + "/.qa/bin"
        os.makedirs(b); os.makedirs(self.home + "/repos/alpha"); os.makedirs(self.home + "/run", mode=0o700)
        shutil.copy(QA + "/fake-claude", b + "/claude"); os.chmod(b + "/claude", 0o755)
        shutil.copy(QA + "/fake-agy", b + "/agy"); os.chmod(b + "/agy", 0o755)
        with open(self.home + "/.claude.json", "w") as f:
            json.dump({"oauthAccount": {"emailAddress": "qa@halv-qa.invalid", "organizationUuid": "00000000-0000-4000-8000-000000000000", "organizationName": "Halv QA fixture"}}, f)
        for rc in (".profile", ".bash_profile", ".bashrc", ".zshenv"):
            with open(self.home + "/" + rc, "w") as f:
                f.write('export PATH="%s:$PATH"\n' % b)
        r = self.home + "/repos/alpha"
        subprocess.run(["git", "init", "-q", "-b", "main", r], check=True)
        os.makedirs(r + "/src")  # Two folders: the GTK dialog then has no inline completion after "alpha/".
        with open(r + "/README.md", "w") as f: f.write("# alpha\n")
        subprocess.run(["git", "-C", r, "add", "."], check=True)
        subprocess.run(["git", "-C", r, "-c", "user.name=qa", "-c", "user.email=qa@example.invalid", "commit", "-qm", "init"], check=True)
        return self

    def ctl(self, **kw):
        """Fixture controls: startup, delay, hold (seconds) and fail (bool). None removes one."""
        names = {"startup": ".fake-startup-delay", "delay": ".fake-claude-delay", "hold": ".fake-claude-hold", "fail": ".fake-claude-fail", "stream": ".fake-claude-stream"}
        for k, v in kw.items():
            p = os.path.join(self.home, names[k])
            if v is None or v is False:
                if os.path.exists(p): os.remove(p)
            else:
                with open(p, "w") as f: f.write(str(v))

    # --- WebDriver
    def req(self, method, path, body=None, timeout=90):
        data = None if body is None else json.dumps(body).encode()
        r = urllib.request.Request("http://127.0.0.1:%d%s" % (PORT, path), data=data, method=method, headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(r, timeout=timeout) as x: return json.load(x)["value"]
        except urllib.error.HTTPError as e:
            raise RuntimeError("webdriver %s %s -> %s" % (method, path, e.read().decode()[:400]))

    def start(self, wait=True):
        env = {"HOME": self.home, "USER": "qa", "LOGNAME": "qa", "SHELL": "/bin/bash", "LANG": "en_US.UTF-8",
               "PATH": self.home + "/.qa/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
               "DISPLAY": os.environ["DISPLAY"], "XAUTHORITY": os.environ.get("XAUTHORITY", ""), "XDG_RUNTIME_DIR": self.home + "/run",
               "DBUS_SESSION_BUS_ADDRESS": os.environ.get("DBUS_SESSION_BUS_ADDRESS", ""),
               "TAURI_AUTOMATION": "true", "TAURI_WEBVIEW_AUTOMATION": "true", "RUST_BACKTRACE": "1",
               "WEBKIT_DISABLE_DMABUF_RENDERER": "1", "WEBKIT_DISABLE_COMPOSITING_MODE": "1", "LIBGL_ALWAYS_SOFTWARE": "1"}
        self.env = env
        self.drv_log = open(self.out + "/app.log", "a")
        self.drv = subprocess.Popen(["/usr/bin/WebKitWebDriver", "--port=%d" % PORT], env=env, stdout=self.drv_log, stderr=self.drv_log, start_new_session=True)
        for _ in range(100):
            try: self.req("GET", "/status", timeout=2); break
            except Exception: time.sleep(.1)
        t = time.time()
        v = self.req("POST", "/session", {"capabilities": {"alwaysMatch": {"webkitgtk:browserOptions": {"binary": BIN, "args": []}}}}, timeout=120)
        self.sid = v["sessionId"]
        say(self.name, "started pid", self.pids(), "in %.1fs" % (time.time() - t))
        if wait:
            self.until(lambda: self.js("return document.readyState==='complete' && document.body.innerText.trim().length>0"), 60, "page text")
        return self

    def pids(self):
        out = []
        for p in os.listdir("/proc"):
            if not p.isdigit(): continue
            try: exe = os.readlink("/proc/%s/exe" % p)
            except OSError: continue
            if re.fullmatch(EXE, exe.replace(" (deleted)", "")): out.append(int(p))
        return sorted(out)

    def kill(self):
        """SIGKILL only the test app, found by the exact path of its binary."""
        p = self.pids(); t = time.time()
        for x in p: os.kill(x, signal.SIGKILL)
        say(self.name, "SIGKILL", p)
        self.end()
        return t

    def quit(self):
        """The quit of the app itself (plugin-process exit), then a check that it ended."""
        try: self.js("window.__TAURI_INTERNALS__.invoke('plugin:process|exit',{code:0}); return 1")
        except Exception as e: say("quit:", str(e)[:120])
        end = time.time() + 20
        while time.time() < end and self.pids(): time.sleep(.2)
        left = self.pids(); say(self.name, "quit, processes left", left)
        self.end(); return not left

    def flags(self, **extra):
        for k, v in {**LS, **extra}.items(): self.js("localStorage.setItem(arguments[0],arguments[1])", k, v)

    def press(self, *seq):
        """Real key events: each item is a list of keys that are held together."""
        acts = []
        for keys in seq:
            acts += [{"type": "keyDown", "value": k} for k in keys] + [{"type": "keyUp", "value": k} for k in reversed(keys)]
        self.req("POST", self.s("/actions"), {"actions": [{"type": "key", "id": "kbd", "actions": acts}]})

    def ajs(self, code, *args):
        """Async page script: `code` is the body of an async function."""
        r = self.req("POST", self.s("/execute/async"), {"script": "const done=arguments[arguments.length-1],a=[...arguments];(async()=>{" + code + "})().then(v=>done({v:v??null}),e=>done({e:String(e&&e.message||e)}))", "args": list(args)})
        if "e" in r: raise RuntimeError(r["e"])
        return r["v"]

    def text(self): return self.js("return document.body.innerText")

    def pick_folder(self, path):
        """Drive the GTK folder dialog with real keys."""
        def win(): return subprocess.run(["xdotool", "search", "--name", "Choose a project folder"], capture_output=True, text=True).stdout.split()
        w = self.until(win, 20, "folder dialog")[-1]; time.sleep(1); self.xshot("folder-dialog")
        x = lambda *a: subprocess.run(["xdotool", *a])
        x("windowactivate", "--sync", w); x("mousemove", "--window", w, "60", "80"); x("click", "1"); time.sleep(1)  # Home: "Recent" keeps Open disabled.
        x("key", "ctrl+l"); time.sleep(.5); x("key", "ctrl+a"); x("type", "--delay", "15", path); time.sleep(1); self.xshot("folder-typed")
        for _ in range(3):
            x("key", "Return"); time.sleep(2)
            if not win(): return True
        self.xshot("folder-stuck"); raise AssertionError("folder dialog stays open")

    def end(self):
        if self.drv:
            self.drv.terminate()
            try: self.drv.wait(10)
            except Exception: self.drv.kill()
            self.drv = None
        for _ in range(100):
            if not self.pids(): break
            time.sleep(.1)
        time.sleep(1)

    def s(self, path): return "/session/%s%s" % (self.sid, path)
    def js(self, code, *args): return self.req("POST", self.s("/execute/sync"), {"script": code, "args": list(args)})

    def until(self, fn, seconds, what):
        end = time.time() + seconds; last = None
        while time.time() < end:
            try:
                last = fn()
                if last: return last
            except Exception as e: last = e
            time.sleep(.15)
        self.shot("timeout")
        raise AssertionError("timeout: %s (last=%r)" % (what, last))

    def shot(self, label):
        self.shots += 1
        p = "%s/%02d-%s.png" % (self.out, self.shots, label)
        try:
            with open(p, "wb") as f: f.write(base64.b64decode(self.req("GET", self.s("/screenshot"))))
        except Exception as e:
            say("webdriver screenshot failed:", e)
            subprocess.run(["import", "-window", "root", p])
        say("shot", p)

    def xshot(self, label): subprocess.run(["import", "-window", "root", "%s/x11-%s.png" % (self.out, label)])

    def find(self, xpath):
        return [e[KEY] for e in self.req("POST", self.s("/elements"), {"using": "xpath", "value": xpath})]

    def at(self, el, click=True):
        """Move the real pointer to the element, then press it. This also shows a control that appears on hover."""
        o = {KEY: el}; self.js("arguments[0].scrollIntoView({block:'nearest'})", o); acts = [{"type": "pointerMove", "duration": 50, "origin": o, "x": 0, "y": 0}, {"type": "pause", "duration": 250}]
        if click: acts += [{"type": "pointerDown", "button": 0}, {"type": "pause", "duration": 60}, {"type": "pointerUp", "button": 0}]
        self.req("POST", self.s("/actions"), {"actions": [{"type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"}, "actions": acts}]})

    def click(self, xpath, seconds=15):
        def found():
            els = self.find(xpath); shown = [e for e in els if self.js("const r=arguments[0].getBoundingClientRect();return r.width>0&&r.height>0", {KEY: e})]
            return shown or els
        el = self.until(found, seconds, "element " + xpath)[0]
        try: self.req("POST", self.s("/element/%s/click" % el), {})
        except RuntimeError as e:
            if "not interactable" not in str(e): raise
            say("pointer click on", xpath); self.at(el)

    def keys(self, xpath, text):
        el = self.until(lambda: self.find(xpath), 15, "element " + xpath)[0]
        self.req("POST", self.s("/element/%s/value" % el), {"text": text})

    def dump(self, label):
        d = self.js("""return {url:location.href,title:document.title,text:document.body.innerText,
          ls:Object.fromEntries(Object.entries(localStorage).map(([k,v])=>[k,v.slice(0,300)])),
          ctl:[...document.querySelectorAll('button,textarea,input,select,a,[role]')].filter(e=>e.offsetParent).map(e=>[e.tagName,e.getAttribute('role'),e.getAttribute('aria-label')||(e.innerText||'').slice(0,80),e.disabled===true])}""")
        with open("%s/%s.json" % (self.out, label), "w") as f: json.dump(d, f, indent=1)
        return d

    # --- storage
    def db(self, sql, *a):
        c = sqlite3.connect("file:%s?mode=ro" % self.db_path, uri=True, timeout=10)
        try: return c.execute(sql, a).fetchall()
        finally: c.close()

    def log(self):
        try:
            with open(self.home + "/claude-fixture.log") as f: return f.read()
        except FileNotFoundError: return ""
