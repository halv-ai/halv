"""Antigravity tab names (#413) and the resume notice in pt-BR (#414). The old build is the control."""
from common import *

CONTROL = lib.DEFAULT == "old"
N = lambda *n: ["Antigravity %d" % i for i in n]
PT = "O Halv não consegue identificar a conversa do Antigravity neste terminal e não pode retomá-la. O histórico salvo continua aqui. Selecione “Começar do zero” para iniciar uma nova conversa."
NEW = "//button[@aria-label='New tab' or @aria-label='Nova aba']"


def strip(a): return a.js("return [...document.querySelectorAll('.workspace-tab')].map(x=>(x.querySelector('.workspace-tab-title')||x).textContent.trim())")
def sessions(a): return a.ajs("return (await window.__TAURI_INTERNALS__.invoke('agent_session_list')).map(x=>[x.defaultTitle,x.customTitle,x.cliSessionId,x.status])")


def names(a, label, want, live=None):
    time.sleep(1.5); s = strip(a); a.shot(label); check("%s: tab strip" % label, s == want, {"got": s, "want": want})
    side = re.findall(r"^A\n(Antigravity \d+)\n", a.text(), re.M); check("%s: sidebar" % label, sorted(side) == sorted(want), side)
    a.js("document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',code:'Tab',ctrlKey:true,bubbles:true,cancelable:true}))"); time.sleep(.8)
    sw = a.js("return [...document.querySelectorAll('.recent-tab-switcher-title')].map(x=>x.textContent)")
    a.js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));window.dispatchEvent(new KeyboardEvent('keyup',{key:'Control',bubbles:true}))"); time.sleep(.5)
    check("%s: Ctrl+Tab list" % label, sorted(sw) == (sorted(want) if len(want) > 1 else []), sw)
    ss = sessions(a); say(label, "sessions", json.dumps(ss))
    if live is not None: check("%s: live sessions" % label, len(ss) == live, len(ss))


def profile(name, **flags):
    a = App(name).fresh(); d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")  # The app reads this file as "signed in".
    a.start(); time.sleep(5); a.flags(**flags)
    a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    if not a.find("//*[@data-launcher-item='agent:antigravity']"):
        a.shot("no-launcher"); say("items", a.js("return [...document.querySelectorAll('[data-launcher-item]')].map(e=>e.dataset.launcherItem)"))
        p = a.find("//*[starts-with(@data-launcher-item,'project:')]")
        if p: a.req("POST", a.s("/element/%s/click" % p[0]), {}); time.sleep(2)
        say("items", a.js("return [...document.querySelectorAll('[data-launcher-item]')].map(e=>e.dataset.launcherItem)"))
    return a


def first(a): a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40); a.until(lambda: len(strip(a)) == 1, 25, "first tab"); time.sleep(4)
def new(a):
    n = len(strip(a)); a.click(NEW); a.click("//*[@role='menuitem'][contains(.,'Antigravity')]"); a.until(lambda: len(strip(a)) == n + 1, 25, "one more tab"); time.sleep(3)


def rename(a, old, name):
    a.js("const o={bubbles:true,cancelable:true,detail:2};[...document.querySelectorAll('.workspace-tab')].find(x=>x.innerText.trim()===arguments[0]).dispatchEvent(new MouseEvent('dblclick',o))", old)
    a.until(lambda: a.find("//input[@data-tab-rename-input]"), 5, "rename field"); a.press([CTRL, "a"]); a.keys("//input[@data-tab-rename-input]", name)
    v = a.js("return document.querySelector('[data-tab-rename-input]')?.value"); check("rename field text", v == name, v); a.press([ENTER]); time.sleep(1.5)


def restart(a): a.kill(); sweep(); a.start(); time.sleep(9)


def close(a, title):
    """Like a person: put the pointer on the tab, which shows its close button, then press the button."""
    btn = "//button[@aria-label='Close tab %s']" % title
    t = a.find("//*[contains(concat(' ',@class,' '),' workspace-tab ')][@aria-label='%s']" % title)[0]
    a.at(t, click=False); time.sleep(.5); el = a.find(btn)[0]; a.shot("hover-close")
    say("close button on hover", a.js("return getComputedStyle(arguments[0]).visibility", {lib.KEY: el}))
    try: a.at(el)
    except RuntimeError as e:
        say("pointer:", str(e)[:200]); r = a.js("const r=arguments[0].getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]", {lib.KEY: el})
        w = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "Halv"], capture_output=True, text=True).stdout.split()[-1]
        for x in ((r[0] - 40, r[1]), r): subprocess.run(["xdotool", "mousemove", "--window", w, str(round(x[0])), str(round(x[1]))]); time.sleep(.5)
        a.shot("x11-hover-close"); subprocess.run(["xdotool", "click", "1"])
    time.sleep(2.5)


def reuse():
    a = profile("tabs-reuse"); first(a); new(a); names(a, "two", N(1, 2), 2)
    close(a, "Antigravity 1")
    d = a.js("return [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(e=>e.offsetParent).map(e=>e.innerText)"); say("dialogs", d)
    names(a, "closed-first", N(2)); new(a); names(a, "reuse", N(2, 1), 2)
    restart(a); names(a, "reuse-restart", N(2, 1), 0); new(a); names(a, "reuse-restart-new", N(2, 1, 3)); a.kill()


def renamed():
    a = profile("tabs-rename"); first(a); rename(a, "Antigravity 1", "Antigravity 2"); names(a, "renamed", N(2)); new(a); names(a, "renamed-new", N(2, 3))
    restart(a); names(a, "renamed-restart", N(2, 3), 0); new(a); names(a, "renamed-restart-new", N(2, 3, 4)); a.kill()


def rename_restart():
    a = profile("tabs-alone"); first(a); rename(a, "Antigravity 1", "Antigravity 2"); restart(a); names(a, "alone-restart", N(2), 0); new(a); names(a, "alone-restart-new", N(2, 3)); a.kill()


def burst():
    a = profile("tabs-burst"); first(a); rename(a, "Antigravity 1", "Antigravity 2")
    a.ajs("""const s=ms=>new Promise(r=>setTimeout(r,ms));
      for(let i=0;i<3;i++){document.querySelector('button[aria-label="New tab"]').click();let b;for(let k=0;k<50&&!b;k++){await s(50);b=[...document.querySelectorAll('[role=menuitem]')].find(e=>e.innerText.includes('Antigravity'))}b.click()}""")
    a.until(lambda: len(strip(a)) == 4, 30, "four tabs"); time.sleep(5); s = strip(a); a.shot("burst"); check("three rapid opens get distinct names", sorted(s) == N(2, 3, 4, 5), s)
    r = a.ajs("""const invoke=window.__TAURI_INTERNALS__.invoke,x=(await invoke('agent_session_list')).find(x=>x.agentKind==='antigravity');
      const args={agentKind:'antigravity',lane:{kind:'custom',env:[]},cwd:x.cwd,projectId:x.projectId,cols:90,rows:24};
      return (await Promise.all([1,2,3].map(()=>invoke('agent_terminal_create',args)))).map(s=>s.defaultTitle)""")
    check("three launches at the same time get distinct names", sorted(r) == N(6, 7, 8), r); a.kill()


def notice():
    a = profile("notice-pt", **{"halv.language": "pt-BR"}); first(a); restart(a); a.shot("saved")
    card = lambda: a.js("return [...document.querySelectorAll('.terminal-exit-card')].filter(e=>e.offsetParent).map(e=>e.innerText)")
    a.until(card, 20, "saved terminal card"); say("card", card()); n = open(a.home + "/.qa/agy.log").read().count(" terminal ")
    check("the card is in pt-BR", any("Terminal salvo" in c and "Retomar" in c and "Começar do zero" in c for c in card()), card())
    a.click("//*[contains(@class,'terminal-exit-card')]//button[normalize-space(.)='Retomar' or normalize-space(.)='Resume']"); time.sleep(4); t = a.text(); a.shot("notice")
    check("Retomar shows the notice in pt-BR", PT in t, [l for l in t.splitlines() if "Antigravity" in l and len(l) > 60]); check("no English notice", "cannot tell which Antigravity" not in t)
    check("Retomar starts no terminal", open(a.home + "/.qa/agy.log").read().count(" terminal ") == n)
    a.click("//*[contains(@class,'terminal-exit-card')]//button[normalize-space(.)='Começar do zero' or normalize-space(.)='Start fresh']"); time.sleep(6); a.shot("fresh")
    m = open(a.home + "/.qa/agy.log").read().count(" terminal "); check("Começar do zero starts one terminal", m == n + 1, [n, m]); s = strip(a); check("the tab keeps its name", s == N(1), s); a.kill()


install(lib.DEFAULT)
ONLY = os.environ.get("QA_ONLY", "").split()
for f in (reuse, renamed, rename_restart, burst, notice):
    if not ONLY or f.__name__ in ONLY: run(f)
finish(CONTROL)
