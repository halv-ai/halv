"""QA of PR #467: Stop before the prompt, in the real Linux app with a fake CLI.

Send, Stop and Escape are real X11 events (XTest). The page only records the times. The offset of Stop counts from
the first moment that the page shows "Stop response"; the time from the Send click is recorded too."""
import base64, ctypes, json, os, re, shutil, sqlite3, subprocess, sys, threading, time, traceback
import lib
from lib import App, KEY, LS, OUT, install, say, sweep

CLI = os.environ["QA_CLI"]; CONTROL = os.environ.get("QA_CONTROL") == "1"; REPEAT = int(os.environ.get("QA_REPEAT", "6"))
ONLY = [x for x in os.environ.get("QA_ONLY", "").split(",") if x]
ENTER, ESC = "\ue007", "\ue00c"; LABELS = ["Send message", "Stop response", "Queue message after the current response", "Steer the current response"]
RESULTS, ROWS = [], []; serial = 0


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok))); say("PASS" if ok else "FAIL", name, json.dumps(detail, ensure_ascii=False)[:2500]); return ok


# --- real pointer and keyboard
class X:
    def __init__(self):
        self.x = ctypes.CDLL("libX11.so.6"); self.t = ctypes.CDLL("libXtst.so.6"); self.x.XOpenDisplay.restype = ctypes.c_void_p; self.x.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        self.d = ctypes.c_void_p(self.x.XOpenDisplay(None)); assert self.d.value, "no X display"
    def move(self, x, y): self.t.XTestFakeMotionEvent(self.d, -1, int(x), int(y), ctypes.c_ulong(0)); self.x.XFlush(self.d)
    def click(self):
        self.t.XTestFakeButtonEvent(self.d, 1, 1, ctypes.c_ulong(0)); self.x.XFlush(self.d); time.sleep(.004)
        self.t.XTestFakeButtonEvent(self.d, 1, 0, ctypes.c_ulong(0)); self.x.XFlush(self.d)
    def key(self, sym):
        k = self.x.XKeysymToKeycode(self.d, sym)
        for down in (1, 0): self.t.XTestFakeKeyEvent(self.d, k, down, ctypes.c_ulong(0))
        self.x.XFlush(self.d)
    def type(self, s):
        for c in s: self.key(ord(c)); time.sleep(.003)
RETURN, ESCAPE = 0xFF0D, 0xFF1B
x11 = X()

PAGE = """
if(!window.__qa){const q=window.__qa={log:[],labels:arguments[0]};
 q.shown=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0};
 q.button=()=>[...document.querySelectorAll('button[aria-label]')].find(b=>q.labels.includes(b.getAttribute('aria-label'))&&q.shown(b));
 q.box=()=>[...document.querySelectorAll('textarea[aria-label="Message"],textarea[aria-label="Direct shell command"]')].find(q.shown);
 q.rows=()=>[...document.querySelectorAll('button[aria-label="Remove queued message"]')].filter(q.shown);
 q.rect=e=>{const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]};
 const add=o=>q.log.push(Object.assign({t:performance.timeOrigin+performance.now()},o));
 for(const ev of ['mousemove','click','keydown'])window.addEventListener(ev,e=>{
  if(ev==='mousemove'){q.mouse=[e.clientX,e.clientY];return}
  add({ev,trusted:e.isTrusted,key:e.key,label:e.target.closest?.('button')?.getAttribute('aria-label')??null})},true);
 let label,rows;q.wait=[];
 const look=()=>{const b=q.button(),l=b?.getAttribute('aria-label')??null,n=q.rows().length;
  if(l!==label){label=l;add({ev:'label',label:l})} if(n!==rows){rows=n;add({ev:'rows',n})}
  q.wait=q.wait.filter(w=>!w(l,n,b))};
 new MutationObserver(look).observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:['aria-label','class','disabled']});look()}
return 1"""


class Halv:
    """One running app with one CLI."""
    def __init__(self, a): self.a = a
    def js(self, code, *args): return self.a.js("const q=window.__qa;" + code, *args)
    def hook(self):
        """Page recorder, and the position of the page on the X screen."""
        a = self.a; a.js(PAGE, LABELS)
        for p in ((700, 500), (705, 505)): x11.move(*p); time.sleep(.3)
        m = a.until(lambda: self.js("return q.mouse??null"), 10, "pointer position"); self.off = (705 - m[0], 505 - m[1])
    def start(self):
        self.a.start(); self.a.until(lambda: self.a.js("return document.body.innerText.length>20"), 60, "page"); time.sleep(5); self.hook()
    def screen(self, p): return p[0] + self.off[0], p[1] + self.off[1]
    def label(self): return self.js("return q.button()?.getAttribute('aria-label')??null")
    def idle(self, seconds=30): self.a.until(lambda: self.label() == "Send message", seconds, "idle composer")
    def fill(self, text, clear=False):
        a = self.a; el = a.until(lambda: self.js("return q.box()??null"), 20, "composer")
        self.js("arguments[0].focus()", el)
        if clear and self.js("return q.box().value"): a.press(["\ue009", "a"], ["\ue003"]); time.sleep(.3)
        if text: a.req("POST", a.s("/element/%s/value" % el[KEY]), {"text": text})
    def ui(self):
        return self.js("""const b=q.box(),f=b?.closest('form')??b?.parentElement?.parentElement;
          return {box:b?.value??null,label:q.button()?.getAttribute('aria-label')??null,
          chips:[...(f?.querySelectorAll('button[aria-label^="Remove "]')??[])].filter(q.shown).map(e=>e.getAttribute('aria-label').slice(7)).filter(x=>x!=='queued message'),
          queue:q.rows().map(e=>e.parentElement.querySelector('span.truncate')?.textContent??e.parentElement.innerText),
          queueText:q.rows().map(e=>e.parentElement.innerText),
          held:/the queue waits until you send again/i.test(document.body.innerText)}""")
    def new(self):
        """A new text conversation, from the launcher or from the New tab menu."""
        a = self.a
        if a.find("//button[@aria-label='New tab']"):
            a.click("//button[@aria-label='New tab']"); a.click("//*[@role='menuitem'][contains(.,'Text conversation')]")
        else: a.click("//*[@data-launcher-item='text']")
        a.until(lambda: self.js("return !!q.box()"), 20, "composer"); time.sleep(.8)

    # --- what the profile and the CLI have
    def events(self, tok=None, ev=None):
        out = [json.loads(l) for l in open(self.a.home + "/cli.jsonl") if l.strip()]
        return [e for e in out if (tok is None or e.get("token") == tok) and (ev is None or e["ev"] == ev)]
    def prompts(self, tok): return len(self.events(tok, "prompt"))
    def where(self, tok):
        """Each place that has the message now, and how many times."""
        a = self.a; u = self.ui(); like = "%" + tok + "%"
        q = [t for r in a.db("select queue from held_queues") for x in json.loads(r[0]) for t in [x["text"]] if tok in t]
        return {"composer": (u["box"] or "").count(tok), "queue_ui": sum(tok in t for t in u["queueText"]), "queue_db": len(q),
                "history": a.db("select count(*) from messages where role='user' and content like ?", like)[0][0],
                "draft_db": a.db("select count(*) from conversations where draft like ?", like)[0][0], "cli": self.prompts(tok)}, u
    def answered(self, tok, seconds=30):
        self.a.until(lambda: self.events(tok, "completed"), seconds, "answer to " + tok); self.idle()

    # --- the measured action
    def arm(self, cond):
        """Waits in the page for the condition; the answer has the position of the main button. Start it before the action."""
        r = {}
        def go():
            try: r["v"] = self.a.ajs("const q=window.__qa;return await new Promise(ok=>{const f=(l,n,b)=>{if(!(" + cond + "))return false;ok({t:performance.timeOrigin+performance.now(),at:b?q.rect(b):null,label:l});return true};q.wait.push(f);setTimeout(()=>ok(null),25000)})")
            except Exception as e: r["e"] = str(e)
        self.js("q.log.length=0"); t = threading.Thread(target=go); t.start(); time.sleep(.4); return t, r
    def seen(self, armed):
        t, r = armed; t.join(40); assert r.get("v"), "the condition was not seen: %s" % r; return r["v"]
    def aim(self): p = self.js("return q.rect(q.button())"); x11.move(*self.screen(p)); time.sleep(.35)
    def stop_at(self, v, ms):
        """Real click on Stop `ms` after v['t']."""
        x11.move(*self.screen(v["at"])); d = v["t"] / 1000 + ms / 1000 - time.time()
        if d > 0: time.sleep(d)
        x11.click(); time.sleep(.12)
        if not any(e["ev"] == "click" and e["label"] == "Stop response" for e in self.js("return q.log")):
            p = self.js("const b=q.button();return b?.getAttribute('aria-label')==='Stop response'?q.rect(b):null")
            if p: x11.move(*self.screen(p)); x11.click(); time.sleep(.1)
    def times(self):
        """ms after the Send event."""
        log = self.js("return q.log"); send = next((e["t"] for e in log if e["ev"] == "click" and e["label"] == "Send message" or e["ev"] == "keydown" and e["key"] == "Enter"), None)
        out = {"trusted": all(e["trusted"] for e in log if e["ev"] in ("click", "keydown"))}
        for k, f in (("shown", lambda e: e["ev"] == "label" and e["label"] == "Stop response"), ("stop", lambda e: e["ev"] == "click" and e["label"] == "Stop response"), ("esc", lambda e: e["ev"] == "keydown" and e["key"] == "Escape")):
            v = next((e["t"] for e in log if f(e)), None)
            if v and send: out[k] = round(v - send)
        out["_send"] = send; return out


def tok(kind, end):
    global serial; serial += 1; return "qa3848%s%s%03d%s" % (CLI[1], kind, serial, end)


def lock_db(a): c = sqlite3.connect(a.db_path, timeout=20, isolation_level=None); c.execute("begin immediate"); return c


def png():
    p = OUT + "/qa-image.png"
    if not os.path.exists(p):
        from PIL import Image; Image.new("RGB", (64, 48), (220, 60, 40)).save(p)
    return p


def attach(h):
    """The image goes through the file input of the composer."""
    a = h.a; el = h.js("return [...document.querySelectorAll('input[type=file][accept*=\"image/png\"]')].find(e=>e.closest('form')===q.box().closest('form'))??null")
    try: a.req("POST", a.s("/element/%s/value" % el[KEY]), {"text": png()}); how = "file input"
    except Exception as e:
        say("file input by WebDriver:", str(e)[:200]); how = "change event with a File"
        h.js("const s=atob(arguments[1]),u=Uint8Array.from(s,c=>c.charCodeAt(0)),d=new DataTransfer();d.items.add(new File([u],'qa-image.png',{type:'image/png'}));arguments[0].files=d.files;arguments[0].dispatchEvent(new Event('change',{bubbles:true}))", el, base64.b64encode(open(png(), "rb").read()).decode())
    a.until(lambda: "qa-image.png" in h.ui()["chips"], 10, "image chip"); return how


def refer(h, title):
    h.fill("@" + title); time.sleep(1); el = h.a.until(lambda: h.js("return [...document.querySelectorAll('button')].find(b=>q.shown(b)&&b.innerText.startsWith('@'+arguments[0])&&b.innerText.includes('Conversation'))??null", title), 10, "mention of " + title)
    h.a.at(el[KEY]); h.a.until(lambda: any(title in c for c in h.ui()["chips"]), 10, "reference chip")


def verdict(w, u):
    """Where one stopped message is. BACK, KEPT (the CLI has it) or a problem."""
    back = w["composer"] + max(w["queue_ui"], w["queue_db"])
    if back + w["history"] == 0: return "LOST"
    if w["cli"] and back: return "BACK AND SENT"
    if w["cli"] > 1: return "SENT TWICE"
    if back + w["history"] > 1: return "DOUBLED"
    if w["cli"]: return "KEPT"
    return "BACK" if back else "HISTORY ONLY"


def ongoing(h):
    """A conversation with one finished answer and a live CLI session."""
    p = tok("w", "p"); h.new(); h.fill("warm up " + p); x11.key(RETURN); h.answered(p); time.sleep(1.2)


def one(h, kind, ms, extra=False, title=None):
    a = h.a; s = tok(kind[0], "s"); text = "write the report " + s; row = {"case": "%s %d ms%s" % (kind, ms, " + image + reference" if extra == "image" else " + reference" if extra else ""), "token": s}
    if kind == "ongoing": ongoing(h)
    else: h.new()
    if extra: refer(h, title); row["attached_by"] = attach(h) if extra == "image" else "reference only"
    h.fill(text, clear=not extra); time.sleep(.6); before = h.ui(); row["before"] = before["chips"]; assert before["box"] == text and before["label"] == "Send message", before
    h.aim(); armed = h.arm("l==='Stop response'"); x11.click(); v = h.seen(armed); h.stop_at(v, ms); time.sleep(.5)
    if extra: a.shot(s + "-after-stop")
    h.idle(20); time.sleep(3.5); t = h.times(); w, u = h.where(s); send = t.pop("_send") or 0; row.update(t)
    got = h.events(s, "prompt"); row.update(where=w, result=verdict(w, u), prompt_at_cli=round(got[0]["t"] - send) if got else None, chips=u["chips"], pieces=len(h.events(s, "piece")))
    problems = [] if row["result"] in ("BACK", "KEPT") else [row["result"]]
    if "stop" not in row: problems.append("GAP: no click on Stop")
    if row["result"] == "BACK" and u["box"] != text: problems.append("composer has %r" % u["box"])
    if row["result"] == "BACK" and w["composer"] and w["draft_db"] != 1: problems.append("draft on disk %d times" % w["draft_db"])
    if row["result"] == "BACK" and sorted(u["chips"]) != sorted(before["chips"]): problems.append("chips came back as %s" % u["chips"])
    if h.events(s, "completed"): problems.append("the answer went on after Stop")
    if problems or extra: a.shot(s + "-settled")
    # The next Send of the user: the text that came back as it is, or a new message.
    if extra == "image":
        # Claude Code and Codex conversations refuse every image, on main too: the user takes it out before the next Send.
        assert u["box"] == text, "the message with the image is not in the composer"
        for b in h.js("return [...document.querySelectorAll('button[aria-label=\"Remove qa-image.png\"]')].filter(q.shown)"): h.a.at(b[KEY])
        time.sleep(.5)
    if u["box"] == text: x11_focus(h); x11.key(RETURN); nxt = s
    else: nxt = tok("n", "p"); h.fill("next message " + nxt, clear=True); time.sleep(.3); x11.key(RETURN)
    try: h.answered(nxt)
    except AssertionError as e: problems.append("next Send: %s" % str(e)[:120])
    time.sleep(.6); w2, u2 = h.where(s); row["after_next"] = w2; row["next"] = "same text" if nxt == s else "new message"
    if nxt == s and (w2["cli"] != 1 or w2["history"] != 1 or w2["composer"] or w2["queue_db"]): problems.append("after the next Send: %s" % w2)
    if nxt == s and extra and h.events(s, "prompt"): e = h.events(s, "prompt")[-1]; row["sent_with"] = {"images": e["images"], "quoted": e["quoted"]}; e["quoted"] or problems.append("sent without the reference")
    if nxt != s and w2["cli"] != w["cli"] and not w["queue_db"]: problems.append("the stopped message was sent later")
    row["problems"] = problems; ROWS.append(row); say("ROW", "FAIL" if problems else "PASS", json.dumps(row, ensure_ascii=False))
    if problems: h.fill("", clear=True)


def x11_focus(h): h.js("q.box().focus()"); time.sleep(.15)


def matrix(h):
    for n in range(REPEAT):
        for kind in ("new", "ongoing"):
            for ms in (0, 60, 150): guard(h, one, kind, ms)


def live(h):
    """The CLI processes that run now. The app refuses a new session when 32 are active."""
    out = subprocess.run(["ps", "-eo", "pid,args"], capture_output=True, text=True).stdout.splitlines()[1:]
    return [l.strip()[:160] for l in out if h.a.home + "/.qa/bin/" + CLI in l and not re.search(r"/\.qa/bin/\w+ (--version|auth status|login status)", l)]


def matrix_rest(h):
    """The cases that the matrix lost to the limit of 32 sessions. The app opens again first, so each group starts from no session."""
    for kind, times in (("new", (60, 150)), ("ongoing", (0, 60, 150))):
        h.a.quit(); h.start(); h.a.until(lambda: h.js("return !!q.box()"), 20, "composer"); time.sleep(2)
        rows = h.a.db("select count(*) from conversations")[0][0]
        for n in range(2):
            for ms in times: guard(h, one, kind, ms)
        made = h.a.db("select count(*) from conversations")[0][0] - rows; procs = live(h); refused = "agent sessions can run at once" in h.a.text()
        check("%s: far from the limit of 32 sessions" % kind, 0 < len(procs) < 32 and made < 20 and not refused, {"conversations_since_start": made, "cli_processes": len(procs), "sample": procs[:2]})


def stop_waiting(h):
    """SQLite is busy: Send, then a second message to the queue, then Escape. The app shows a queue row only after it is saved, so the second one is still on its way."""
    a = h.a
    for kind in ("new", "ongoing"):
        m, q, n = tok("g", "s"), tok("i", "s"), tok("j", "p"); name = "Stop before the prompt with a second message on its way, " + kind
        restarted(h) if kind == "ongoing" else h.new()
        h.fill("first " + m, clear=True); time.sleep(.5); x11_focus(h); armed = h.arm("l!=='Send message'"); c = lock_db(a); t0 = time.time()
        try:
            x11.key(RETURN); h.seen(armed); x11.type("queued " + q); time.sleep(.2); x11.key(RETURN); time.sleep(.5); x11.key(ESCAPE)
            a.until(lambda: h.js("return q.log.some(e=>e.ev==='keydown'&&e.key==='Escape')"), 1.5, "Escape in the page"); time.sleep(.3)
        finally: held = time.time() - t0; c.execute("rollback"); c.close()
        time.sleep(7); wm, u = h.where(m); wq, _ = h.where(q); a.shot(m); d = {"lock_s": round(held, 2), "first": wm, "second": wq, "ui": u}
        once = lambda w: w["composer"] + max(w["queue_ui"], w["queue_db"]) == 1 and not w["cli"] and not w["history"]
        check(name + ": the lock was shorter than the 5 s of the app", held < 4.5, d)
        check(name + ": the stopped message is there once and the CLI did not get it", once(wm), d)
        check(name + ": the second message is there once and the CLI did not get it", once(wq), d)
        if not u["box"]: h.fill("go on " + n)
        time.sleep(.3); x11_focus(h); x11.key(RETURN)
        try: a.until(lambda: h.events(m, "completed") and h.events(q, "completed"), 60, "both answers"); h.idle()
        except AssertionError as e: say(str(e)[:200])
        time.sleep(1.5); f = {x: h.where(x)[0] for x in (m, q)}; a.shot(m + "-sent"); order = [e["token"] for e in h.events(None, "prompt") if e["token"] in (m, q, n)]
        check(name + ": after the next Send each message reached the CLI once", all(v["cli"] == 1 and v["history"] == 1 and not v["composer"] and not v["queue_db"] for v in f.values()), {"order": order, "places": f, "ui": h.ui()})


def extras(h):
    title = h.a.db("select title from conversations where title like '%hello%' limit 1")[0][0]; say("reference title", title)
    for n in range(2 if not CONTROL else 1):
        for kind in ("new", "ongoing"):
            for ms in (0, 60, 150): guard(h, one, kind, ms, "reference", title)
    if not CONTROL:
        for kind in ("new", "ongoing"): guard(h, one, kind, 0, "image", title)


def guard(h, fn, *args):
    try: fn(h, *args)
    except Exception:
        say("GAP", fn.__name__, args, traceback.format_exc()[-1500:]); ROWS.append({"case": "%s %s" % (fn.__name__, args[:2]), "result": "GAP", "problems": ["GAP: driver"]})
        if not h.a.pids(): check("the app is still running", False); h.start()
        else: h.a.shot("gap"); recover(h)


def recover(h):
    for _ in range(3): x11.key(ESCAPE); time.sleep(.5)
    try:
        h.idle(20); h.fill("", clear=True)
        for b in h.js("return [...q.box().closest('form').querySelectorAll('button[aria-label^=\"Remove \"]')].filter(q.shown)"): h.a.at(b[KEY]); time.sleep(.3)
    except Exception as e: say("recover:", str(e)[:200])


def later(h, kind, ms, locked):
    """New text typed after Send, then Escape. `locked`: SQLite is busy, so the Stop is before the prompt for sure."""
    a = h.a; s = tok("l", "s"); n = tok("m", "p"); name = "typed after Send, %s, Escape at %d ms%s" % (kind, ms, ", busy disk" if locked else "")
    if kind == "ongoing": ongoing(h)
    else: h.new()
    h.fill("write the report " + s, clear=True); time.sleep(.5); x11_focus(h); armed = h.arm("l!=='Send message'"); c = lock_db(a) if locked else None
    try:
        x11.key(RETURN); v = h.seen(armed); x11.type("later " + n); d = v["t"] / 1000 + ms / 1000 - time.time()
        if d > 0: time.sleep(d)
        x11.key(ESCAPE); a.until(lambda: h.js("return q.log.some(e=>e.ev==='keydown'&&e.key==='Escape')"), 4, "Escape in the page"); time.sleep(.4)
    finally:
        free = time.time() * 1000
        if c: c.execute("rollback"); c.close()
    time.sleep(5); t = h.times(); sent = t.pop("_send"); raw = [json.loads(l) for l in open(a.home + "/cli.jsonl")]
    t.update(unlock=round(free - sent), prompt=[round(e["t"] - sent) for e in raw if e["ev"] == "prompt" and e.get("token") == s], interrupt=[round(e["t"] - sent) for e in raw if e["ev"] == "control" and e.get("token") == s]); say("TIMES", CLI, kind, json.dumps(t)); w, u = h.where(s); wn, _ = h.where(n); a.shot(s); r = verdict(w, u); d = {"times": t, "stopped": w, "typed": wn, "ui": u, "result": r}
    if r == "KEPT" and not locked: say("INFO", name, "the CLI had the prompt already", json.dumps(d)); check(name + ": the new text stays in the composer", u["box"] == "later " + n, u["box"])
    else:
        check(name + ": the new text stays in the composer", u["box"] == "later " + n and wn["cli"] == 0, d)
        check(name + ": the stopped message waits once at the head of the queue", r == "BACK" and w["queue_db"] == w["queue_ui"] == 1 and w["composer"] == 0 and s in u["queueText"][0] and u["held"], r)
    x11_focus(h); x11.key(RETURN)
    try: h.answered(n, 40); a.until(lambda: not h.ui()["queue"], 40, "empty queue"); h.idle()
    except AssertionError as e: say(str(e)[:200])
    time.sleep(1); w, _ = h.where(s); wn, _ = h.where(n); order = [e["token"] for e in h.events(None, "prompt") if e["token"] in (s, n)]
    check(name + ": the next Send delivers each message once", w["cli"] == 1 and wn["cli"] == 1 and w["history"] == wn["history"] == 1 and not w["queue_db"], {"order": order, "stopped": w, "typed": wn})


def typed(h):
    for kind in ("new", "ongoing"):
        guard(h, later, kind, 0, True)
        for ms in (60, 150): guard(h, later, kind, ms, False)


def restarted(h):
    """An ongoing conversation after the app opened again. In a live session Enter steers the running turn, and the queue is not used."""
    ongoing(h); h.a.quit(); h.start(); h.a.until(lambda: h.js("return !!q.box()"), 20, "composer"); time.sleep(2)


def enqueue(h, q):
    h.fill("queued " + q); time.sleep(.3)
    h.a.until(lambda: h.label() == "Queue message after the current response", 5, "queue button"); x11_focus(h); x11.key(RETURN)
    h.a.until(lambda: any(q in t for t in h.ui()["queueText"]), 10, "queued message " + q)


def queue_case(h, kind, ms, how, locked):
    """The first message runs, two wait. It is stopped after its first words, and the next one again when it leaves the queue."""
    a = h.a; m, q1, q2 = tok("a", "l"), tok("b", "s"), tok("c", "p"); name = kind + ", queue message, Stop at %d ms%s, then %s" % (ms, ", busy disk" if locked else "", how)
    restarted(h) if kind == "ongoing" else h.new()
    h.fill("first " + m); x11.key(RETURN); a.until(lambda: len(h.events(m, "piece")) > 2, 30, "first words")
    for q in (q1, q2): enqueue(h, q)
    time.sleep(.6)
    u = h.ui(); assert len(u["queue"]) == 2 and u["label"] == "Stop response", u
    h.aim(); armed = h.arm("n<2&&l==='Stop response'"); c = None; x11.click()
    if locked:  # The disk gets busy when the next message leaves the queue on the screen.
        v = h.seen(armed); c = lock_db(a)
    else: v = h.seen(armed)
    try: h.js("q.log.length=0"); h.stop_at(v, ms); time.sleep(.4)
    finally:
        if c: c.execute("rollback"); c.close()
    time.sleep(5); w, u = h.where(q1); w2, _ = h.where(q2); wm, _ = h.where(m); r = verdict(w, u); a.shot(q1); d = {"first": wm, "stopped": w, "waiting": w2, "ui": u, "result": r}
    check(name + ": Stop after the prompt keeps the first message in the history only", wm["history"] == 1 and wm["cli"] == 1 and not wm["composer"] and not wm["queue_db"], wm)
    check(name + ": the stopped queue message is in one place", r in ("BACK", "KEPT"), d)
    if r == "BACK": check(name + ": it is the head of the held queue", w["queue_db"] == w["queue_ui"] == 1 and q1 in u["queueText"][0] and w2["queue_db"] == 1 and w2["cli"] == 0, u)
    else: say("INFO", name, "the CLI had the queue message already")
    sent = len(h.events(None, "prompt")); (a.kill if how == "SIGKILL" else a.quit)(); h.start(); time.sleep(6)
    h_open(h, q1 if r == "BACK" else q2); w1, u = h.where(q1); w3, _ = h.where(q2); a.shot(q1 + "-reopened"); same = ("queue_db", "history", "cli")
    check(name + ": the same places after the app opens again, and nothing is sent", all(w1[k] == w[k] for k in same) and all(w3[k] == w2[k] for k in same) and len(h.events(None, "prompt")) == sent, {"stopped": w1, "waiting": w3, "ui": u})
    if r == "BACK": check(name + ": the reopened app shows it once", w1["queue_ui"] + w1["composer"] == 1, u)
    n = tok("d", "p"); h.fill("go on " + n, clear=True); time.sleep(.3); x11.key(RETURN)
    try: h.answered(n, 60); a.until(lambda: not h.ui()["queue"] and h.events(q2, "completed"), 60, "empty queue"); h.idle()
    except AssertionError as e: say(str(e)[:200])
    time.sleep(1); f = {x: h.where(x)[0] for x in (q1, q2, n)}; order = [e["token"] for e in h.events(None, "prompt") if e["token"] in f]
    check(name + ": after the next Send each message reached the CLI once", all(v["cli"] == 1 and v["history"] == 1 and not v["queue_db"] for v in f.values()), {"order": order, "places": f})


def h_open(h, token):
    """Shows the conversation of the token, if the app opened on another one."""
    if token in json.dumps(h.ui()): return
    say("the app opened on another conversation", json.dumps(h.ui())[:400]); h.a.dump("reopened")


def queued(h):
    for kind in ("new", "ongoing"):
        for c in ((0, "quit", False), (60, "SIGKILL", False), (0, "SIGKILL", True), (0, "quit", True)): guard(h, queue_case, kind, *c)


def after_prompt(h):
    """Stop when the answer is on the screen, with one message in the queue."""
    a = h.a
    for kind in ("new", "ongoing"):
        m, q = tok("e", "l"), tok("f", "p"); name = "Stop after the prompt, " + kind
        if kind == "ongoing": restarted(h)
        else: h.new()
        h.fill("first " + m); x11.key(RETURN); a.until(lambda: len(h.events(m, "piece")) > 4, 30, "first words"); enqueue(h, q); time.sleep(.6)
        h.aim(); h.js("q.log.length=0"); x11.click(); h.answered(q, 40); time.sleep(1); w, u = h.where(m); wq, _ = h.where(q); a.shot(m)
        part = a.db("select content from messages where role='assistant' and content like ?", "%" + m + "%")
        check(name + ": the message and the partial answer stay in the history", w["history"] == 1 and w["cli"] == 1 and not w["composer"] and not w["queue_db"] and len(part) == 1 and "END-" not in part[0][0], {"where": w, "partial": part})
        check(name + ": the queue goes on once", wq["cli"] == 1 and wq["history"] == 1 and not wq["queue_db"] and u["box"] == "", wq)


def reopen(h):
    """A message that came back to the composer, then the app ends."""
    a = h.a
    for how in ("quit", "SIGKILL"):
        s = tok("r", "s"); text = "write the report " + s; name = "back in the composer, then " + how; h.new(); h.fill(text, clear=True); time.sleep(.5); h.aim(); armed = h.arm("l==='Stop response'"); c = lock_db(a)
        try: x11.click(); v = h.seen(armed); h.stop_at(v, 60); time.sleep(.3)
        finally: c.execute("rollback"); c.close()
        h.idle(); time.sleep(3); w, u = h.where(s); check(name + ": busy disk, the text is back once", verdict(w, u) == "BACK" and u["box"] == text, w)
        (a.kill if how == "SIGKILL" else a.quit)(); h.start(); time.sleep(3); w, u = h.where(s); a.shot(s)
        check(name + ": still there once, and nothing is sent", w["draft_db"] == 1 and w["history"] == 0 and w["cli"] == 0 and w["queue_db"] == 0 and u["box"] == text, {"where": w, "ui": u})
        h.fill("", clear=True); time.sleep(1.5)


def profile():
    a = App(CLI, CLI).fresh(); a.start(); time.sleep(6); a.flags(); time.sleep(3); a.kill()
    c = sqlite3.connect(a.db_path); c.execute("insert into projects(id,name,root_path,created_at,trust_level) values(1,'alpha',?,datetime('now'),'trusted')", (a.home + "/repos/alpha",)); c.commit(); c.close()
    h = Halv(a); h.start(); a.shot("opened"); a.dump("opened"); return h


def table():
    json.dump(ROWS, open(OUT + "/rows.json", "w"), indent=1, ensure_ascii=False); groups = {}
    for r in ROWS: groups.setdefault(r["case"], []).append(r)
    say("TABLE", CLI, "control" if CONTROL else "head")
    for k in sorted(groups):
        g = groups[k]; n = {}
        for r in g: n[r["result"]] = n.get(r["result"], 0) + 1
        say("  %-42s %2d rows %-40s rows with a problem: %d; Send to Stop %s ms" % (k, len(g), n, sum(bool(r["problems"]) for r in g), sorted(r.get("stop", -1) for r in g)))


if __name__ == "__main__":
    install(lib.DEFAULT); h = None
    try:
        h = profile(); w = tok("h", "p"); h.new() if not h.js("return !!q.box()") else None
        a = h.a; say("project of the composer:", h.js("return document.querySelector('.chat-composer__project')?.innerText??null")); h.fill("hello " + w); time.sleep(.5); x11.key(RETURN); h.answered(w, 60); a.shot("warm-up")
        say("conversations", a.db("select id,title,project_id from conversations"))
        plan = [matrix, extras, typed, after_prompt, reopen, queued] + [f for f in (matrix_rest, stop_waiting) if f.__name__ in ONLY]
        for fn in plan:
            if ONLY and fn.__name__ not in ONLY: continue
            say("=====", fn.__name__)
            guard(h, fn) if fn in (after_prompt, reopen, stop_waiting) else fn(h)
        check("integrity_check", a.db("pragma integrity_check") == [("ok",)])
    except Exception:
        say("ERROR", traceback.format_exc()); RESULTS.append(("the run finished", False)); subprocess.run(["import", "-window", "root", OUT + "/error.png"])
    if h: shutil.copy(h.a.home + "/cli.jsonl", OUT + "/cli.jsonl")
    sweep(); table(); bad = [n for n, ok in RESULTS if not ok] + [r["case"] + ": " + "; ".join(r["problems"]) for r in ROWS if r["problems"]]
    say("SUMMARY", CLI, "checks", sum(ok for _, ok in RESULTS), "of", len(RESULTS), "rows", sum(not r["problems"] for r in ROWS), "of", len(ROWS))
    for b in bad: say("  FAILED:", b)
    sys.exit(1 if bad and not CONTROL else 0)
