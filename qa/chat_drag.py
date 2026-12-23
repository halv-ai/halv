"""PR 449: the chat part of pointer.py again. In the first run the window of the shared browser opened over the app during the first drag."""
from pointer import *


def chat_drag():
    a = App("chat-drag").fresh(); d = a.home + "/.gemini/antigravity-cli"; os.makedirs(d); open(d + "/settings.json", "w").write("{}")
    a.start(); time.sleep(5); a.flags(); a.ajs("return await window.__TAURI_INTERNALS__.invoke('project_add_local',{path:a[0]})", a.home + "/repos/alpha"); time.sleep(3); a.quit(); a.start(); time.sleep(6)
    if not a.find("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']"): a.click("//*[starts-with(@data-launcher-item,'project:')]")
    a.click("//*[@data-launcher-item='antigravity' or @data-launcher-item='agent:antigravity']", 40); a.until(lambda: os.path.isdir(a.home + "/.qa/pane-1"), 40, "terminal pane"); time.sleep(4); size(a, 1200, 800); rest(a)
    for b in a.find("//*[contains(@class,'header-hint')]//button")[:1]: a.click("//*[contains(@class,'header-hint')]//button"); break
    new_tab(a, "text"); a.click(BOX); a.keys(BOX, "QA421-LONG answer"); a.press([ENTER]); a.until(lambda: a.js("return document.body.innerText.includes('Part 14 of the fixture')"), 60, "long answer"); time.sleep(4)
    # The browser starts once. Wait for its window, then put the app in front of it.
    calibrate(a); open_panel(a, False); a.until(lambda: "about:blank" in subprocess.run(["wmctrl", "-l"], capture_output=True, text=True).stdout, 40, "browser window"); time.sleep(4); close_panel(a); go(a, *middle(a, MSG), "click", "1"); check("the app has the focus after the browser window opened", a.js("return document.hasFocus()"))
    for t in ("dark", "light", "dark"): theme(a, t); part(chat, a, t)
    a.kill()


if __name__ == "__main__": install(lib.DEFAULT); run(chat_drag); finish(CONTROL)
