"""A conversation that 1.11.0 started keeps its agent session in the build under test (old: 1.11.0 again, as the control)."""
from common import *
import cases

NOTICE = "could not restore the previous context"


def turns(a):
    out = []
    for l in a.log().splitlines():
        m = re.match(r"\S+ pid=(\d+) prompt #\d+ \[([^]]*)\] (.*)$", l)
        if m and "QA421-" in m[3]: out.append((int(m[1]), m[2], re.findall(r"QA421-[A-Z0-9]+", json.loads(m[3]))[-1]))
    return out


def resume():
    install("old"); a = App("resume").fresh(); open(a.home + "/.fake-claude-transcript", "w").write("1"); first_open(a); project_by_app(a)
    a.click("//*[@data-launcher-item='text']"); a.until(lambda: a.find(BOX), 20, "composer"); time.sleep(1)
    a.keys(BOX, "QA421-BEFORE remember this" + ENTER)
    a.until(lambda: a.db("select 1 from messages where role='assistant'"), 40, "answer"); time.sleep(3)
    say("sessions", a.db("select * from sqlite_master where name like '%session%' and type='table'")[:0], turns(a)); check("1.11.0 quits by itself", a.quit()); sweep()
    install(lib.DEFAULT); a.start(); a.until(lambda: a.find(BOX), 60, "composer"); time.sleep(8)
    v = a.ajs("return await window.__TAURI_INTERNALS__.invoke('plugin:app|version')"); say("version now", v)
    tab(a, "QA421-BEFORE"); a.keys(BOX, "QA421-AFTER go on" + ENTER)
    a.until(lambda: len(turns(a)) >= 2, 40, "second message at the CLI"); time.sleep(6); a.shot("continued"); t = turns(a); say("turns", t)
    check("both messages reach the CLI once and in order", [x[2] for x in t] == ["QA421-BEFORE", "QA421-AFTER"], t)
    argv = [l for l in a.log().splitlines() if "pid=%d argv=" % t[1][0] in l]; check("the new process resumes the saved session", t[0][1] == t[1][1] and any('"--resume", "%s"' % t[0][1] in l for l in argv), t)
    check("no notice of lost context", NOTICE not in a.text()); check("the old answer is still on the screen", "QA fixture answer #1 to: QA421-BEFORE" in a.text())
    a.quit()


run(resume); finish()
