# Interactive mode of the QA fixtures. The CLI fixture runs this file with exec, so its process keeps the name of the CLI.
# It logs its arguments, each line that it receives and the signal that ends it. It changes nothing and has no network.
def tui(agent, args, note):
    import os, re, select, signal, sys, tty
    if not sys.stdin.isatty(): note("interactive without a terminal, exit"); sys.exit(0)
    def stop(n, _): note("signal " + signal.Signals(n).name); os._exit(0)
    for n in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT): signal.signal(n, stop)
    tty.setraw(0); put = lambda s: (sys.stdout.write(s.replace("\n", "\r\n")), sys.stdout.flush())
    wide = [x if len(x) < 70 else x[:67] + "..." for x in args]
    keep = [x for i, x in enumerate(wide) if re.search(r"permission|disallowed|sandbox|approv|^--(plan|yolo|mode|resume|session-id)|^resume$", x) or (i and re.search(r"^--(permission-mode|sandbox|ask-for-approval|approval-mode|mode|resume)$", wide[i - 1]))]
    note("terminal ready"); put("QA fixture of %s, pid %d. Terminal is ready.\nAccess arguments: %s\n> " % (agent, os.getpid(), " ".join(keep) or "(none)"))
    buf, n = b"", 0
    while True:
        chunk = os.read(0, 65536)
        if not chunk: note("terminal closed"); sys.exit(0)
        chunk = re.sub(rb"\x1b\[[0-9;?<>]*[A-Za-z~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[P_^][^\x1b]*\x1b\\", b"", chunk)
        for part in re.split(rb"(\r)", chunk):
            if part != b"\r": buf += part; put(part.decode("utf-8", "replace").replace("\r", "")); continue
            import json
            n += 1; line = buf.decode("utf-8", "replace"); buf = b""; note("terminal line #%d %s" % (n, json.dumps(line[:3000]))); put("\n[received message %d, %d characters]\n> " % (n, len(line)))
