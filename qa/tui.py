# Interactive mode of the QA fixtures. The CLI fixture runs this file with exec, so its process keeps the name of the CLI.
# It logs its arguments, each line that it receives and the signal that ends it. It has no network.
# Like the real CLIs, it shows its state: the window title (all) and the presence file sessions/<pid>.json (Claude).
# Controls in the home folder: .fake-tui-boot and .fake-tui-exit (seconds), .fake-busy-<name> (a turn is open while the file exists).
def tui(agent, args, note, received=None):
    import json, os, re, select, signal, sys, time, tty
    if not sys.stdin.isatty(): note("interactive without a terminal, exit"); sys.exit(0)
    home = os.environ.get("HOME", "/tmp"); path = lambda n: os.path.join(home, n)
    def rd(n):
        try: return float(open(path(n)).read().strip() or 0)
        except Exception: return 0
    config = os.environ.get("CLAUDE_CONFIG_DIR") or path(".claude"); presence = "%s/sessions/%d.json" % (config, os.getpid()); born = int(time.time() * 1000)
    if agent == "claude": note("config %s" % (os.environ.get("CLAUDE_CONFIG_DIR") or "system"))
    leaving = []
    def stop(n, _):
        note("signal " + signal.Signals(n).name)
        if leaving: return
        leaving.append(n); time.sleep(rd(".fake-tui-exit")); note("exit")
        if os.path.exists(presence): os.remove(presence)
        os._exit(0)
    for n in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT): signal.signal(n, stop)
    boot = rd(".fake-tui-boot")
    if boot: note("terminal boots for %s s" % boot); time.sleep(boot)
    tty.setraw(0); put = lambda s: (sys.stdout.write(s.replace("\n", "\r\n")), sys.stdout.flush())
    state = [None]
    def show(busy, frame=0):
        spin, rest = ("\u2801\u2802\u2804"[frame % 3], "alpha") if agent == "codex" else ("\u25d0\u25d3\u25d1"[frame % 3], "QA fixture")
        if busy or state[0] is not busy: put("\x1b]0;%s\x07" % (spin + " " + rest if busy else rest if agent == "codex" else "\u2733 " + rest))
        if state[0] is not busy:
            if agent == "claude":
                os.makedirs(os.path.dirname(presence), exist_ok=True); tmp = presence + ".tmp"
                with open(tmp, "w") as f: json.dump({"pid": os.getpid(), "cwd": os.getcwd(), "startedAt": born, "status": "busy" if busy else "idle", "updatedAt": int(time.time() * 1000)}, f)
                os.replace(tmp, presence)
            if state[0] is not None: note("state " + ("busy" if busy else "idle"))
        state[0] = busy
    wide = [x if len(x) < 70 else x[:67] + "..." for x in args]
    keep = [x for i, x in enumerate(wide) if re.search(r"permission|disallowed|sandbox|approv|^--(plan|yolo|mode|resume|session-id)|^resume$", x) or (i and re.search(r"^(--(permission-mode|sandbox|ask-for-approval|approval-mode|mode|resume)|resume)$", wide[i - 1]))]
    note("terminal ready"); put("QA fixture of %s, pid %d. Terminal is ready.\nAccess arguments: %s\n> " % (agent, os.getpid(), " ".join(keep) or "(none)")); show(False)
    buf, n, until, frame = b"", 0, 0, 0
    while True:
        r, _, _ = select.select([0], [], [], .3)
        frame += 1; show(os.path.exists(path(".fake-busy-" + agent)) or time.time() < until, frame)
        if not r: continue
        chunk = os.read(0, 65536)
        if not chunk: note("terminal closed"); sys.exit(0)
        chunk = re.sub(rb"\x1b\[[0-9;?<>]*[A-Za-z~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[P_^][^\x1b]*\x1b\\", b"", chunk)
        for part in re.split(rb"(\r)", chunk):
            if part != b"\r": buf += part; put(part.decode("utf-8", "replace").replace("\r", "")); continue
            n += 1; line = buf.decode("utf-8", "replace"); buf = b""; note("terminal line #%d %s" % (n, json.dumps(line[:3000]))); put("\n[received message %d, %d characters]\n> " % (n, len(line)))
            if received: received(line)
            until = time.time() + 1.5
