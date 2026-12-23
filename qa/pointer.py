"""PR 449, by hand of the pointer: the F6 ring is on, then the test drags, scrolls and clicks. The browser panel and the layers above the ring too."""
import functools, http.server, threading
import lib
from ring import *
from PIL import Image, ImageChops

CONTROL = lib.DEFAULT == "before"
STATE = {}
MSG = "textarea[aria-label=Message]"
PANEL = "section[aria-label='Shared browser']"
PAGE = b"""<!doctype html><title>QA449 page</title><style>body{margin:0;font:24px sans-serif;background:#fff;color:#111}button{position:absolute;left:40%;top:200px;width:20%;height:120px;font-size:28px}</style>
<h1>QA449 local page</h1><button onclick="document.title='QA449 clicked';this.textContent='clicked'">Page button</button>"""


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self): self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(PAGE)
    def log_message(self, *a): pass


def part(fn, *args):
    """One part fails, the next parts still run."""
    label = fn.__name__ + " " + " ".join(str(x) for x in args[1:]); say("-----", label)
    try: calibrate(args[0]); fn(*args)
    except Exception: say("ERROR", label, traceback.format_exc()); RESULTS.append((label + " did not finish", False)); args[0].shot("error-" + re.sub(r"\W+", "-", label)[:40])
OFF = [0, 0]
def point(a, x, y):
    g = dict(l.split("=") for l in sh("xdotool", "getwindowgeometry", "--shell", str(int(window(a), 16))).split() if "=" in l); return str(int(int(g["X"]) + x - OFF[0])), str(int(int(g["Y"]) + y - OFF[1]))
def go(a, x, y, *press):
    sh("xdotool", "windowactivate", "--sync", str(int(window(a), 16))); sh("xdotool", "mousemove", *point(a, x, y), *press); time.sleep(.6)
def calibrate(a):
    """The title bar of the window manager moves the page. The page itself says where the pointer is."""
    OFF[:] = [0, 0]; a.js("window.__at=null;window.__atOn||(window.__atOn=1,addEventListener('pointermove',e=>{window.__at=[e.clientX,e.clientY]},true))"); sh("xdotool", "windowactivate", "--sync", str(int(window(a), 16)))
    for x, y in ((500, 400), (520, 420)): move(a, x, y); time.sleep(.4)
    got = a.js("return window.__at"); OFF[:] = [got[0] - 520, got[1] - 420]; move(a, 500, 400); time.sleep(.4); now = a.js("return window.__at"); check("the pointer lands where the test points", abs(now[0] - 500) <= 1 and abs(now[1] - 400) <= 1, {"offset": list(OFF), "now": now}); rest(a)
def move(a, x, y): sh("xdotool", "mousemove", *point(a, x, y))
def ring_on(a, label, want):
    f = to(a, want); f = look(a, label); check(label + ": F6 gives a whole ring", whole(f["px"]) and len(f["rings"]) == 1, {"percent of each side": f["px"], "rings": f["rings"], "active": f["active"]}); return f
def still(a, label): f = look(a, label); check(label + ": the ring is still whole", whole(f["px"]), {"px": f["px"], "rings": f["rings"], "active": f["active"]}); return f
def region_box(a, name="main"): return a.js("const r=document.querySelector('[data-pane-region='+arguments[0]+']').getBoundingClientRect();return [r.x,r.y,r.width,r.height]", name)
def gone(a, label, box, color): f = look(a, label); p = frac("%s/%02d-%s.png" % (a.out, a.shots, label), box, color, 24); check(label + ": the ring is gone", not whole(p) and not f["marks"], {"px": p, "rings": f["rings"], "marks": f["marks"]})


# --- terminal
ROWS = "const x=[...document.querySelectorAll('.terminal-pane .xterm')].find(e=>e.getBoundingClientRect().width>0),s=x.querySelector('.xterm-screen').getBoundingClientRect();return {screen:[s.x,s.y,s.width,s.height],rows:[...x.querySelectorAll('.xterm-rows>div')].map(e=>{const r=e.getBoundingClientRect();return [r.y,r.height,e.textContent.replace(/\\u00a0/g,' ').trimEnd()]}),selection:[...x.querySelectorAll('.xterm-selection>div')].map(e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})}"
COPY = """const x=[...document.querySelectorAll('.terminal-pane .xterm')].find(e=>e.getBoundingClientRect().width>0),d=new DataTransfer(),e=new ClipboardEvent('copy',{clipboardData:d,bubbles:true,cancelable:true});
  x.dispatchEvent(e);return (e.clipboardData||d).getData('text/plain')"""
def lines(m): return [r[2] for r in m["rows"] if r[2]]
def num(text): n = re.findall(r"QA449 line (\d+)", text); return [int(x) for x in n]


def terminal(a, t):
    term_click(a); f = ring_on(a, t + "-terminal-ring", "terminal"); color, box = f["color"], f["box"]; m = a.js(ROWS); s = m["screen"]; bottom = lines(m); say("rows", len(m["rows"]), bottom[:2], bottom[-2:])
    # Wheel up, then down, with the pointer over the text.
    move(a, s[0] + s[2] / 2, s[1] + s[3] / 2); time.sleep(.3); sh("xdotool", "click", "--repeat", "12", "--delay", "40", "4"); time.sleep(1); up = lines(a.js(ROWS))
    check(t + ": the wheel scrolls the terminal history up with the ring on", num(up[0]) and num(bottom[-2] + bottom[-1]) and num(up[0])[0] < num(bottom[0])[0] - 5, {"first line before": bottom[0], "after": up[0]}); still(a, t + "-terminal-scrolled-up")
    # A drag over whole lines, that starts while the ring is on.
    m = a.js(ROWS); r = m["rows"]; i, j = 6, 11; x1, y1, x2, y2 = s[0] + 2, r[i][0] + r[i][1] / 2, s[0] + s[2] - 3, r[j][0] + r[j][1] / 2; want = "\n".join(x[2] for x in r[i:j + 1])
    move(a, x1, y1); time.sleep(.3); g = a.js(NOW); check(t + ": the ring is on when the drag starts", g["marks"] == 1 and g["terminal"], {"marks": g["marks"], "active": g["active"]}); sh("xdotool", "mousedown", "1"); time.sleep(.2)
    for k in range(1, 13): move(a, x1 + (x2 - x1) * k / 12, y1 + (y2 - y1) * k / 12); time.sleep(.04)
    time.sleep(.4); held = a.js(ROWS); a.shot(t + "-terminal-drag-held"); sh("xdotool", "mouseup", "1"); time.sleep(.5); got = a.js(COPY); m = a.js(ROWS)
    check(t + ": the selection is painted while the button is down", len(held["selection"]) > 0 and sum(q[3] for q in held["selection"]) >= 5 * r[i][1], held["selection"])
    check(t + ": the drag selects exactly the six lines under the pointer", got.replace("\r", "") .split("\n") == want.split("\n"), {"got": got, "want": want}); check(t + ": the selection stays after the button is up", len(m["selection"]) > 0, m["selection"]); gone(a, t + "-terminal-selected", box, color)
    # F6 all the way round: the ring comes back and the selection stays.
    rest(a); to(a, "terminal"); still(a, t + "-terminal-ring-over-selection"); check(t + ": F6 keeps the selection", a.js(COPY) == got, a.js(COPY)[:80])
    # A word, with two clicks on it while the ring is on.
    y = r[8][0] + r[8][1] / 2; move(a, s[0] + 8, y); time.sleep(.3); sh("xdotool", "click", "--repeat", "2", "--delay", "80", "1"); time.sleep(.5); word = a.js(COPY); a.shot(t + "-terminal-word"); check(t + ": two clicks select a word", word == "QA449", word)
    # The wheel down goes back to the last line.
    rest(a); to(a, "terminal"); move(a, s[0] + s[2] / 2, s[1] + s[3] / 2); sh("xdotool", "click", "--repeat", "30", "--delay", "30", "5"); time.sleep(1); check(t + ": the wheel goes back to the last line", lines(a.js(ROWS))[-1] == bottom[-1], lines(a.js(ROWS))[-1]); still(a, t + "-terminal-scrolled-down")
    # A drag over the top edge: the terminal scrolls and the selection grows.
    m = a.js(ROWS); r = m["rows"]; x = s[0] + s[2] / 2; move(a, x, r[10][0] + 4); time.sleep(.2); top = num(r[0][2])[0]; sh("xdotool", "mousedown", "1"); time.sleep(.1)
    for y in (r[6][0], r[2][0], box[1] + 1, box[1] - 12, box[1] - 30): move(a, x, y); time.sleep(.1)
    time.sleep(1.5); sh("xdotool", "mouseup", "1"); time.sleep(.4); got = num(a.js(COPY)); a.shot(t + "-terminal-drag-over-edge"); check(t + ": a drag over the top edge scrolls and selects the history", bool(got) and got[0] < top - 3 and got == list(range(got[0], got[-1] + 1)), {"first line on the screen": top, "selected": [got[0], got[-1]] if got else got})
    # A click removes the selection. The ring that comes back is the only thing that changes.
    go(a, s[0] + s[2] / 2, s[1] + s[3] / 2, "click", "1"); check(t + ": a click removes the selection", a.js(COPY) == "", a.js(COPY)[:60]); sh("xdotool", "click", "--repeat", "80", "--delay", "10", "5"); rest(a)


# --- chat
SCROLL = """const reg=document.querySelector('[data-pane-region=main]'),e=[...reg.querySelectorAll('*')].filter(x=>x.scrollHeight>x.clientHeight+80&&/auto|scroll/.test(getComputedStyle(x).overflowY)&&!x.closest('.xterm')).sort((p,q)=>q.clientHeight*q.clientWidth-p.clientHeight*p.clientWidth)[0];if(!e)return null;const r=e.getBoundingClientRect();return {top:e.scrollTop,max:e.scrollHeight-e.clientHeight,box:[r.x,r.y,r.width,r.height]}"""
def chat(a, t):
    focus = lambda: (go(a, *middle(a, MSG), "click", "1"), rest(a)); fresh_chat(a); focus(); f = ring_on(a, t + "-chat-ring", "main"); s = a.js(SCROLL); say("chat scroller", s); b = s["box"]
    move(a, b[0] + b[2] / 2, b[1] + b[3] / 2); time.sleep(.3); sh("xdotool", "click", "--repeat", "8", "--delay", "40", "4"); time.sleep(1.2); u = a.js(SCROLL); check(t + ": the wheel scrolls the chat with the ring on", u["top"] < s["top"] - 100, [s["top"], u["top"], s["max"]]); still(a, t + "-chat-scrolled")
    p = a.js("""const q=arguments[0];for(const e of document.querySelectorAll('[data-pane-region=main] p')){const r=e.getBoundingClientRect();if(/^Part \\d+/.test(e.textContent)&&r.y>q[1]+40&&r.bottom<q[1]+q[3]-60){return {text:e.textContent,box:[r.x,r.y,r.width,r.height]}}}return null""", b); x, y, w, h = p["box"]; lh = min(h, 24)
    move(a, x + 1, y + lh / 2); time.sleep(.3); g = a.js(NOW); check(t + ": the ring is on when the drag in the chat starts", g["marks"] == 1, g["active"]); sh("xdotool", "mousedown", "1"); [(move(a, x + 1 + 18 * k, y + lh / 2), time.sleep(.04)) for k in range(1, 13)]; time.sleep(.3); a.shot(t + "-chat-drag-held"); sh("xdotool", "mouseup", "1"); time.sleep(.4)
    sel = a.js("return String(getSelection())"); check(t + ": the drag selects the text of the answer", len(sel) > 12 and p["text"].startswith(sel.strip()), {"selected": sel, "paragraph": p["text"][:60]}); gone(a, t + "-chat-selected", f["box"], f["color"])
    focus(); to(a, "main"); c = a.js("""const q=arguments[0];const e=[...document.querySelectorAll('[data-pane-region=main] button')].find(e=>{const r=e.getBoundingClientRect();return /copy/i.test(e.getAttribute('aria-label')||e.innerText)&&r.width>0&&r.y>q[1]+20&&r.bottom<q[1]+q[3]-20});if(!e)return null;window.__hit=0;e.addEventListener('click',()=>window.__hit++,{once:true});const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,e.getAttribute('aria-label')||e.innerText]""", b); say("copy button", c)
    check(t + ": the chat shows a copy button", bool(c))
    if c: go(a, c[0], c[1], "click", "1"); check(t + ": a click with the ring on reaches the button in the chat", a.js("return window.__hit") == 1, c[2]); gone(a, t + "-chat-clicked", f["box"], f["color"])
    rest(a); go(a, b[0] + b[2] / 2, b[1] + b[3] / 2); sh("xdotool", "click", "--repeat", "20", "--delay", "20", "5"); rest(a)


# --- browser panel
PBOX = """const p=document.querySelector(arguments[0]),n=e=>e.tagName+' '+(e.getAttribute('aria-label')||e.getAttribute('alt')||(e.children.length?'':e.textContent)||e.className).toString().trim().slice(0,50);
  return {window:[innerWidth,innerHeight],position:getComputedStyle(p).position,boxes:[p,...p.querySelectorAll('*')].map(e=>{const r=e.getBoundingClientRect();return [n(e),[r.x,r.y,r.width,r.height].map(v=>Math.round(v*100)/100)]}),scroll:[p.scrollWidth,p.clientWidth,p.scrollHeight,p.clientHeight]}"""
OPEN = "//section[@aria-label='Shared browser']"
def open_panel(a, page=True):
    if not a.find(OPEN): go(a, *middle(a, MSG), "click", "1"); real(a, "ctrl+shift+b"); a.until(lambda: a.find(OPEN), 20, "browser panel")
    if page: a.until(lambda: a.find(OPEN + "//img"), 60, "page in the panel"); time.sleep(2.5)
def close_panel(a):
    if a.find(OPEN): go(a, *spot(a, "×"), "click", "1"); a.until(lambda: not a.find(OPEN), 10, "chat"); time.sleep(.8)
def fresh_panel(a):
    """F6 goes back to the control of a region that had the focus last. A new panel has none, so the panel itself takes the ring."""
    close_panel(a); open_panel(a); rest(a)
def fresh_chat(a): open_panel(a, False); time.sleep(1); close_panel(a); rest(a)
def forced(a, label):
    a.js(FORCE, True); time.sleep(.3); a.shot(label); p = frac("%s/%02d-%s.png" % (a.out, a.shots, label), region_box(a), a.js(NOW)["color"], 24); a.js(FORCE, False); check(label + ": the layer of the ring draws four sides over this content", whole(p), p)
def boxes(a, label):
    r = a.js(PBOX, PANEL); STATE[label] = r; a.js("document.querySelector(arguments[0]).style.position='static'", PANEL); s = a.js(PBOX, PANEL); a.js("document.querySelector(arguments[0]).style.position=''", PANEL)
    diff = [(x, y) for x, y in zip(r["boxes"], s["boxes"]) if x != y]; check(label + ": the position of the section moves nothing in the panel", not diff and r["scroll"] == s["scroll"] and len(r["boxes"]) > 10, {"boxes": len(r["boxes"]), "different": diff[:6], "position": r["position"], "scroll": r["scroll"]})
def button(a, name): return "//section[@aria-label='Shared browser']//button[normalize-space(.)='%s' or @aria-label='%s']" % (name, name)
def pressed(a, name): return a.js("return [...document.querySelectorAll(arguments[0]+' button')].find(e=>e.innerText.trim().startsWith(arguments[1]))?.getAttribute('aria-pressed')", PANEL, name)
def spot(a, name): return a.js("const e=[...document.querySelectorAll(arguments[0]+' button')].find(e=>(e.getAttribute('aria-label')||e.innerText.trim()).startsWith(arguments[1]));const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]", PANEL, name)
def panel_ring(a, label):
    f = to(a, "main"); f = look(a, label); b = region_box(a); p = frac("%s/%02d-%s.png" % (a.out, a.shots, label), b, f["color"], 24)
    check(label + ": the browser panel has a whole ring", whole(p), {"percent of each side": p, "active": f["active"], "rings": f["rings"], "box": b}); return b, f["color"]
def browser_open(a, port):
    go(a, *middle(a, MSG), "click", "1"); rest(a); real(a, "ctrl+shift+b"); a.until(lambda: a.find("//section[@aria-label='Shared browser']"), 20, "browser panel"); time.sleep(1); a.shot("browser-first"); boxes(a, "blank page"); a.until(lambda: not a.js("return document.body.innerText.includes('Starting dedicated browser')"), 60, "dedicated browser"); time.sleep(2); a.shot("browser-started"); boxes(a, "started browser")
    css = "input[aria-label='Browser address']"; go(a, *middle(a, css), "click", "1"); real(a, "ctrl+a"); sh("xdotool", "type", "--delay", "15", "http://127.0.0.1:%d/" % port); real(a, "Return"); a.until(lambda: a.find("//section[@aria-label='Shared browser']//img"), 60, "page in the panel"); time.sleep(3); rest(a); a.shot("browser-page"); boxes(a, "page 1200x800")
    size(a, 900, 640); boxes(a, "page 900x640"); a.shot("browser-900"); size(a, 1200, 800); calibrate(a)
def browser(a, t):
    fresh_panel(a); b, c = panel_ring(a, t + "-browser-ring"); hits = a.js("const p=document.querySelector(arguments[0]);return [...p.querySelectorAll('button,input,img')].filter(e=>e.getBoundingClientRect().width>0).map(e=>{const r=e.getBoundingClientRect(),h=document.elementFromPoint(r.x+r.width/2,r.y+Math.min(r.height/2,100));return [e.getAttribute('aria-label')||e.innerText||e.tagName,e===h||e.contains(h)]})", PANEL)
    check(t + ": the pointer reaches every control of the panel with the ring on", hits and all(ok for _, ok in hits), hits)
    image = lambda: a.js("const e=document.querySelector(arguments[0]+' img'),r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.width*260/e.naturalWidth]", PANEL); alt = lambda: a.js("return document.querySelector(arguments[0]+' img').alt", PANEL); note = lambda: a.js("return document.querySelector(arguments[0]+' aside')?.innerText??null", PANEL)
    # Annotate: the click, the note and the control that F6 gives back.
    was = pressed(a, "Annotate"); go(a, *spot(a, "Annotate"), "click", "1"); now = pressed(a, "Annotate"); check(t + ": a click on Annotate works with the ring on", (was, now) == ("false", "true"), [was, now]); gone(a, t + "-browser-annotate", b, c)
    go(a, *image(), "click", "1"); ok = a.until(note, 20, "annotation form"); check(t + ": with Annotate on, a click on the page opens the note", "Page annotation" in ok and "Page button" in ok, ok[:120]); rest(a); forced(a, t + "-browser-note-forced")
    to(a, "main"); f = look(a, t + "-browser-F6-back"); say("NOTE F6 goes back to", f["active"], f["px"], f["rings"]); check(t + ": F6 shows a ring in the panel after its controls had the focus", f["region"] == "main" and len(f["rings"]) == 1, {"active": f["active"], "px": f["px"], "rings": f["rings"]})
    # Browser settings.
    fresh_panel(a); panel_ring(a, t + "-browser-ring-2"); was = pressed(a, "Browser settings"); go(a, *spot(a, "Browser settings"), "click", "1"); time.sleep(.5); now = pressed(a, "Browser settings"); check(t + ": a click on Browser settings works with the ring on", (was, now) == ("false", "true"), [was, now]); rest(a); a.shot(t + "-browser-settings"); forced(a, t + "-browser-settings-forced")
    # The page itself, then Reload.
    fresh_panel(a); panel_ring(a, t + "-browser-ring-3"); go(a, *image(), "click", "1"); time.sleep(3); check(t + ": a click on the page reaches the page", "clicked" in alt(), alt()); rest(a); a.shot(t + "-browser-page-clicked")
    fresh_panel(a); panel_ring(a, t + "-browser-ring-4"); go(a, *spot(a, "reload"), "click", "1"); time.sleep(3); check(t + ": Reload works with the ring on", "QA449 page" in alt(), alt())
    # Tab goes on from the panel and each control shows its focus.
    fresh_panel(a); tabs_from(a, t + "-browser", 7)
def tabs_from(a, label, n):
    to(a, "main"); out = []
    for i in range(n):
        real(a, "Tab"); f = look(a, "%s-tab%d" % (label, i)); shown = a.js("const e=document.activeElement,s=getComputedStyle(e);return {outline:s.outlineStyle!=='none'&&parseFloat(s.outlineWidth)>0,shadow:s.boxShadow,border:s.borderColor,visible:e.matches(':focus-visible')}"); out.append((f["active"], shown["outline"], max(f["px"].values()), f["rings"]))
    check(label + ": Tab shows the focus on each control", all(o or p >= 80 for _, o, p, _ in out) and len({x[0] for x in out}) > 2, out)


def chat_tab(a): fresh_chat(a); go(a, *middle(a, MSG), "click", "1"); rest(a); tabs_from(a, "chat", 5)


# --- layers above the ring
FORCE = """const s=[...document.styleSheets].find(s=>{try{return s.cssRules.length>0}catch{return false}});if(arguments[0])s.insertRule("[data-pane-region=main]::after{content:'';position:absolute;inset:0;z-index:var(--layer-raised-content);border:2px solid rgb(var(--focus-ring, var(--accent)));pointer-events:none}",s.cssRules.length);else s.deleteRule(s.cssRules.length-1);return s.cssRules.length"""
def above(a, label, css, crosses=True):
    """The worst case: the ring stays on while the layer is open. The pixels of the layer must be the same with and without the ring."""
    b = a.js("""const box=e=>e.getBoundingClientRect(),open=e=>{const r=box(e);if(r.width<=20)return false;return [.2,.5,.8].some(k=>e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height*k)))};
      let e=[...document.querySelectorAll(arguments[0])].filter(open).pop();if(!e)return null;if(box(e).width>=innerWidth)e=[...e.children].filter(open).pop();const r=box(e);return [r.x,r.y,r.width,r.height]""", css)
    if not b: return check(label + ": the layer is open", False, css)
    f = a.js(NOW); say("focus while open", label, f["active"], f["rings"]); a.js("document.documentElement.style.setProperty('caret-color','transparent')"); a.shot(label); p = "%s/%02d-%s.png" % (a.out, a.shots, label); a.js(FORCE, True); time.sleep(.4); a.shot(label + "-forced"); q = "%s/%02d-%s-forced.png" % (a.out, a.shots, label); r = region_box(a); a.js(FORCE, False)
    x, y, w, h = b; edge = 14; box = (round(x + 2), round(y + 2), round(x + w - 2), round(y + h - 2)); A, B = Image.open(p).convert("RGB"), Image.open(q).convert("RGB"); d = ImageChops.difference(A.crop(box), B.crop(box)).convert("L").point(lambda v: 255 if v > 24 else 0); n = d.histogram()[255]
    on = frac(q, r, f["color"], 30); cross = not (x > r[0] + 4 and y > r[1] + 4 and x + w < r[0] + r[2] - 4 and y + h < r[1] + r[3] - 4); check(label + ": the layer covers the ring", n < 60, {"pixels of the ring inside the layer": n, "layer": b, "region": r, "crosses the edge of the region": cross, "forced ring": on, "where": d.getbbox()})
def esc(a): a.press([ESC]); time.sleep(.7)
def layers(a, t, kind):
    if kind == "browser" or kind == "chat":
        if kind == "chat": go(a, *middle(a, MSG), "click", "1"); rest(a)
        to(a, "main"); real(a, "ctrl+k"); time.sleep(.8); above(a, "%s-%s-palette" % (t, kind), "[role=dialog]"); esc(a); f = look(a, "%s-%s-palette-closed" % (t, kind)); say("NOTE after the palette", f["active"], f["rings"], f["px"])
        to(a, "main"); real(a, "ctrl+comma"); time.sleep(1.2); above(a, "%s-%s-settings" % (t, kind), "[role=dialog]"); esc(a)
    a.click(MENU); time.sleep(.6); rest(a); above(a, "%s-%s-app-menu" % (t, kind), "details[open] > :not(summary)"); a.click(MENU); time.sleep(.5)
    x, y = middle(a, "[data-pane-region=tabs] [role=tab][aria-selected=true]"); go(a, x, y, "click", "3"); time.sleep(.5); above(a, "%s-%s-tab-menu" % (t, kind), "[role=menu]"); esc(a)
    n = a.find("//button[@aria-label='New tab'] | //summary[@aria-label='New tab']")
    if n: a.click("//button[@aria-label='New tab'] | //summary[@aria-label='New tab']"); time.sleep(.7); rest(a); above(a, "%s-%s-new-tab" % (t, kind), "[role=menu]"); esc(a)
    if kind == "terminal" and a.find("//summary[@aria-label='Split terminal right']"): a.click("//summary[@aria-label='Split terminal right']"); time.sleep(.6); above(a, t + "-terminal-split-menu", ".terminal-split-menu-popover"); a.click("//summary[@aria-label='Split terminal right']")
    rest(a)


def pointer():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); threading.Thread(target=srv.serve_forever, daemon=True).start(); port = srv.server_address[1]
    a = App("pointer").fresh(); d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")
    a.start(); time.sleep(5); a.flags(); a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    if not a.find("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']"): a.click("//*[starts-with(@data-launcher-item,'project:')]")
    a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40); a.until(lambda: os.path.isdir(a.home + "/.qa/pane-1"), 40, "terminal pane"); time.sleep(4); size(a, 1200, 800); rest(a)
    for b in a.find("//*[contains(@class,'header-hint')]//button")[:1]: a.click("//*[contains(@class,'header-hint')]//button"); break
    with open(a.home + "/.qa/pane-1/cmd.tmp", "w") as f: f.write("\r\n" + "".join("QA449 line %04d of the history of the terminal\r\n" % i for i in range(1, 301)))
    os.rename(a.home + "/.qa/pane-1/cmd.tmp", a.home + "/.qa/pane-1/cmd"); time.sleep(3); a.shot("history"); say("rows", lines(a.js(ROWS))[-2:])
    for t in ("light", "dark"): theme(a, t); part(terminal, a, t); part(layers, a, t, "terminal")
    new_tab(a, "text"); a.click(BOX); a.keys(BOX, "QA421-LONG answer"); a.press([ENTER]); a.until(lambda: a.js("return document.body.innerText.includes('Part 14 of the fixture')"), 60, "long answer"); time.sleep(4)
    for t in ("dark", "light"): theme(a, t); part(chat, a, t); part(layers, a, t, "chat")
    part(browser_open, a, port); part(chat_tab, a)
    for t in ("light", "dark"): theme(a, t); part(browser, a, t); part(layers, a, t, "browser")
    json.dump(STATE, open(a.out + "/panel-boxes.json", "w"), indent=1)
    part(fresh_panel, a); close_panel(a); check("the last button of the panel closes it", not a.find("//section[@aria-label='Shared browser']")); a.shot("browser-closed")
    text = open(a.out + "/app.log", errors="replace").read(); check("no panic in the app log", "panicked" not in text); a.kill()


if __name__ == "__main__": install(lib.DEFAULT); run(pointer); finish(CONTROL)
