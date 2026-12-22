"""The basic flow on an empty profile of the release head."""
from common import *


def basic():
    install("head"); a = App("basic").fresh(); a.start(); time.sleep(8); a.shot("first-open"); say("FIRST OPEN", a.text()[:600]); a.xshot("first-open")
    a.flags(); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    version_ui(a, "1.12.1"); project_by_ui(a)
    a.click("//*[@data-launcher-item='text']"); a.until(lambda: a.find(BOX), 20, "composer"); time.sleep(1)
    a.keys(BOX, "QA421-HELLO basic flow" + ENTER)
    a.until(lambda: "QA fixture answer #1" in a.text(), 40, "answer on the screen"); time.sleep(2); a.shot("answer")
    check("a message gets its reply", a.db("select role from messages order by rowid") == [("user",), ("assistant",)], a.db("select role,content from messages order by rowid"))
    a.click("//button[@aria-label='New tab']"); time.sleep(1); a.shot("new-tab-menu"); a.click("//*[@role='menuitem'][contains(.,'New Terminal')]"); time.sleep(6)
    a.shot("terminal"); f = a.home + "/repos/alpha/terminal-ok"
    w = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "Halv"], capture_output=True, text=True).stdout.split()
    say("windows", w); a.js("const t=[...document.querySelectorAll('.xterm-helper-textarea')].find(e=>e.closest('.terminal-pane,section')?.offsetParent);t?.focus();return !!t")
    if w: subprocess.run(["xdotool", "windowfocus", w[-1]]); time.sleep(.5)
    subprocess.run(["xdotool", "type", "--delay", "40", "echo QA421-SHELL > terminal-ok; cat terminal-ok; pwd"]); subprocess.run(["xdotool", "key", "Return"]); time.sleep(4); a.shot("terminal-command")
    got = open(f).read().strip() if os.path.exists(f) else None; check("the terminal runs a typed command in the project folder", got == "QA421-SHELL", got)
    before = rows(a); check("the app quits by itself", a.quit()); sweep(); a.start(); time.sleep(12); a.shot("reopened"); a.dump("reopened"); t = a.text()
    check("reopen keeps the data", rows(a) == before, rows(a)); check("reopen shows the project and the conversation", "alpha" in t and "QA421-HELLO" in t)
    bad = [l for l in open(a.out + "/app.log") if re.search(r"panicked|SQLITE_|database is locked|migration", l, re.I)]
    check("no panic or database error in the app output", not bad, bad[:5])
    al = a.js("return [...document.querySelectorAll('[role=alert]')].filter(e=>e.offsetParent).map(e=>e.innerText)"); check("no error on the screen after the reopen", not al, al)
    a.click("//*[@role='tab'][contains(.,'QA421-HELLO')]"); time.sleep(2); a.keys(BOX, "QA421-SECOND after reopen" + ENTER)
    a.until(lambda: len(a.db("select 1 from messages where role='assistant'")) == 2, 40, "second answer"); time.sleep(2); a.shot("after-reopen-message"); check("a message after the reopen gets its reply", True, ""); a.quit()


run(basic); finish()
