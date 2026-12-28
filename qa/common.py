"""Checks and page actions that the scripts share."""
import json, os, re, shutil, sqlite3, subprocess, sys, time, traceback
import lib
from lib import App, LS, OUT, say, install, sweep

RESULTS = []
BOX = "//textarea[@aria-label='Message']"
ENTER, SHIFT, TAB, CTRL, ESC = "\ue007", "\ue008", "\ue004", "\ue009", "\ue00c"


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok))); say("PASS" if ok else "FAIL", name, json.dumps(detail, ensure_ascii=False)); return ok


def run(fn, *args):
    label = fn.__name__; say("=====", label)
    try: fn(*args)
    except Exception:
        say("ERROR", label, traceback.format_exc()); RESULTS.append((label + " did not finish", False))
        subprocess.run(["import", "-window", "root", "%s/error-%s.png" % (OUT, label)])
    finally: sweep()


def finish(control=False):
    for d in os.listdir("/tmp/h409") if os.path.isdir("/tmp/h409") else []:
        for f in ("claude-fixture.log", "codex-fixture.log", "kimi-fixture.log", "gemini-fixture.log", ".qa/agy.log"):
            p = "/tmp/h409/%s/%s" % (d, f)
            if os.path.exists(p) and os.path.isdir(OUT + "/" + d): shutil.copy(p, OUT + "/" + d + "/" + os.path.basename(f))
    say("SUMMARY", sum(ok for _, ok in RESULTS), "of", len(RESULTS), "checks passed", "(control build)" if control else "")
    for n, ok in RESULTS:
        if not ok: say("  FAILED:", n)
    sys.exit(0 if control or all(ok for _, ok in RESULTS) else 1)


def first_open(a, **flags):
    """First start of an empty profile, with the welcome screens marked as seen."""
    a.start(); time.sleep(6); a.flags(**flags); time.sleep(3)
    a.quit(); a.start(); time.sleep(6)


def project_by_ui(a):
    """New project, through the real folder dialog."""
    a.shot("before-project")
    a.click("//*[@data-launcher-item='new-project'] | //button[starts-with(normalize-space(.),'New project')]")
    a.pick_folder(a.home + "/repos/alpha")
    a.until(lambda: a.db("select 1 from projects"), 20, "project row")
    a.until(lambda: a.find("//*[@data-launcher-item]"), 20, "workspace launcher"); time.sleep(2); a.shot("project-launcher")
    say("projects", a.db("select id,name,root_path,trust_level from projects"))


def rows(a):
    return {"projects": a.db("select id,name,root_path from projects order by id"),
            "conversations": a.db("select id,title,project_id,draft from conversations order by id"),
            "messages": a.db("select conversation_id,role,content from messages order by rowid"),
            "held_queues": [(c, [x["text"] for x in json.loads(q)]) for c, q in a.db("select conversation_id,queue from held_queues order by 1")]}


def version_ui(a, want):
    v = a.ajs("return await window.__TAURI_INTERNALS__.invoke('plugin:app|version')")
    check("the running app reports version " + want, v == want, v)
    a.press([CTRL, ","]); time.sleep(2)
    if not a.js("return document.body.innerText.includes('Current version')"):
        b = a.js("const b=[...document.querySelectorAll('[role=dialog] button, nav button, aside button, button')].filter(e=>e.offsetParent&&/^(System|Settings)/.test((e.getAttribute('aria-label')||e.innerText).trim()));return b.map(e=>(e.getAttribute('aria-label')||e.innerText).trim().split('\\n')[0])")
        say("settings buttons", b)
        if "System" not in b and "Settings" in b: a.click("//button[normalize-space(.)='Settings' or @aria-label='Settings']"); time.sleep(2)
        a.click("//*[@role='dialog']//button[starts-with(normalize-space(.),'System')]"); time.sleep(1.5)
    line = a.js("const p=[...document.querySelectorAll('p')].find(e=>e.offsetParent&&e.innerText.startsWith('Current version'));p?.scrollIntoView({block:'center'});return p?.innerText??null")
    a.shot("version"); check("Settings shows the current version " + want, line == "Current version " + want, line)
    a.press([ESC]); time.sleep(1)
