"""A second launch of the app on Linux shows the window that is already open."""
from notify import *
CONTROL = lib.DEFAULT == "old"


def launch(env):
    p = subprocess.Popen([lib.BIN], env=env, stdout=open(OUT + "/second-launch.log", "a"), stderr=subprocess.STDOUT, start_new_session=True); t = time.time()
    try: return p.wait(20), round(time.time() - t, 1)
    except subprocess.TimeoutExpired: p.kill(); return "still running after 20 s", 20


def second():
    a, one, two = setup("second"); one.select(); pid = a.pids()
    env = dict(x.split("=", 1) for x in open("/proc/%d/environ" % pid[0]).read().split("\0") if "=" in x and not x.startswith("TAURI_")); say("app", pid)
    for place in ("hidden", "minimized", "behind another window", "in front"):
        cover = None; one.select()
        if place == "hidden": hide(a)
        elif place == "minimized": sh("xdotool", "windowminimize", windows(a)[0]); time.sleep(1.5); check("the window is minimized", minimized(windows(a)[0]))
        elif place.startswith("behind"):
            cover = subprocess.Popen(["xev", "-geometry", "1300x800+20+40", "-name", "Another app"], stdout=subprocess.DEVNULL); time.sleep(1); sh("wmctrl", "-a", "Another app"); a.until(lambda: not front(a), 8, "another window in front")
        a.xshot(place.replace(" ", "-") + "-a-before"); before = state(a); rc = launch(env); end = time.time() + 8
        while time.time() < end and not (front(a) and top(a)): time.sleep(.2)
        time.sleep(1); s = state(a); a.xshot(place.replace(" ", "-") + "-b-after")
        check("second launch, window %s: the new process ends by itself" % place, rc[0] == 0, rc)
        check("second launch, window %s: the same single process runs, with one window" % place, a.pids() == pid and len(windows(a)) == 1, [a.pids(), windows(a)])
        check("second launch, window %s: the window is in front with the focus" % place, front(a) and top(a), s)
        check("second launch, window %s: the tab and its pane are the same" % place, (s["tab"], s["panes"]) == (one.name, [one.sid]), [before, s])
        if cover: cover.kill(); cover.wait()
    hide(a); ps = [subprocess.Popen([lib.BIN], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True) for _ in range(3)]; time.sleep(10)
    check("three launches at the same time: one process and one window in front", a.pids() == pid and front(a) and len(windows(a)) == 1, [[p.poll() for p in ps], a.pids(), windows(a)]); a.xshot("three-launches"); done(a)


install(lib.DEFAULT); run(second); finish(CONTROL)
