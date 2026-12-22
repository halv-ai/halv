"""Measure and capture the collapsed diff rail of the real app on Linux."""
from common import *

CONTROL = lib.DEFAULT == "before"
BUTTON = "//button[contains(@class,'diff-rail-edge-button')]"
MEASURE = """const b=document.querySelector('.diff-rail-edge-button');if(!b)return null;
  const box=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right}};
  const leaf=[...b.querySelectorAll('span')].filter(e=>!e.children.length);
  const pane=[...document.querySelectorAll('.terminal-pane')].find(e=>e.getBoundingClientRect().width>0);
  return {window:innerWidth,rail:box(b.closest('aside')),button:box(b),buttonMode:getComputedStyle(b).writingMode,
    icon:box(leaf.find(e=>e.textContent==='◧')),label:box(leaf.find(e=>e.textContent==='DIFF')),
    labelMode:getComputedStyle(leaf.find(e=>e.textContent==='DIFF')).writingMode,pane:pane?box(pane):null}"""


def rail():
    a = App("rail").fresh(); d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")
    a.start(); time.sleep(5); a.flags(**{"halv.language": "pt-BR"})
    a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    say("user agent", a.js("return navigator.userAgent"))
    if not a.find("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']"): a.click("//*[starts-with(@data-launcher-item,'project:')]")
    a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40)
    a.until(lambda: os.path.isdir(a.home + "/.qa/pane-1"), 40, "terminal pane"); time.sleep(4)
    m = a.until(lambda: a.js(MEASURE), 15, "collapsed rail"); say("measure", json.dumps(m, ensure_ascii=False))
    a.shot("rail-collapsed"); a.xshot("rail-collapsed")
    r, i, l, p = m["rail"], m["icon"], m["label"], m["pane"]
    check("the label is vertical", m["labelMode"] == "vertical-rl" and l["h"] > l["w"], l)
    check("the label is whole inside the rail and the window", l["x"] >= r["x"] and l["right"] <= min(r["right"], m["window"]), [l, r])
    check("the icon is inside the rail", i["x"] >= r["x"] and i["right"] <= r["right"], [i, r])
    check("the icon does not enter the terminal pane", bool(p) and i["x"] >= p["right"], [i, p])
    a.click(BUTTON); a.until(lambda: a.find("//aside[contains(@class,'diff-rail-open')]"), 10, "open rail"); time.sleep(1.5); a.shot("rail-open")
    check("a click opens the rail", True); a.kill()


install(lib.DEFAULT); run(rail); finish(CONTROL)
