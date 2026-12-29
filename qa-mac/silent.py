#!/usr/bin/env python3
"""Silent terminal exit fix in the real app on macOS (short regression): one message to Claude, one to Kimi, and the preview of the detached terminal. Real keys and pointer."""
from plan import *
import plan as B
CL, KI = P.cid(1), P.cid(2)
RICH = "\\x1b[38:2::200:90:0mQA498 colored line\\x1b[0m\\n\\x1bP+q544e\\x1b\\\\QA498 line after DCS\\n\\x1b(B\\x1b]8;;https://qa.invalid\\x07QA498 link\\x1b]8;;\\x07 \\x1b[1;32mbold\\x1b[0m\\n> "


def fixtures():
    """The terminal fixture also writes text with the sequences that a preview must drop."""
    p = os.path.dirname(Q) + "/qa/tui.py"; s = open(p).read(); mark = 'until = time.time() + 1.5'
    assert s.count(mark) == 1
    if "QA498" not in s: open(p, "w").write(s.replace(mark, 'put("%s"); %s' % (RICH, mark)))
def send_to(title, agent, token):
    tab("^" + re.escape(title)); time.sleep(6); snap(agent + "-before"); info(agent + " tab", ui()); before = P.terminals(H, agent); fullsend(token + " hello")
    try: wait(lambda: len(P.terminals(H, agent)) > len(before), 60, agent + " terminal")
    except AssertionError as e: log(e)
    time.sleep(12); snap(agent + "-after-send"); new = P.terminals(H, agent)[len(before):]
    hits = [("argument", p) for p in new if any(token in x for x in P.argv(H, agent, p) or [])] + [("typed", p) for p, s in P.typed(H, agent) if token in s]
    check(agent + ": the send opens one terminal", len(new) == 1, new)
    check(agent + ": the message reached the agent one time", len(hits) == 1, {"hits": hits, "typed": P.typed(H, agent)})
    u = ui(); s = text(); check(agent + ": the message did not come back to the composer or the queue", token not in (u["box"] or "") and not u["queue"] and not u["held"], u)
    check(agent + ": no error of a failed start", "failed to open" not in s and "did not become ready" not in s, [x for x in s.splitlines() if "ready" in x or "failed" in x][:6]); return new
def messages():
    base_([(CL, "Claude term", "claude", "ask", {"mode": "agent"}), (KI, "Kimi term", "kimi", "ask", {"mode": "agent"}), P.OTHER])
    send_to("Claude term", "claude", "QA498-C1"); send_to("Kimi term", "kimi", "QA498-K1")
    # A typed line in the Kimi terminal gives the rich output, so the saved scrollback has all the sequences.
    time.sleep(4); n = len(P.terminals(H, "kimi")); kill9(); start("after the kill"); front(); time.sleep(6); tab("^Kimi term"); time.sleep(6); t = snap("kimi-detached"); s = text(t)
    check("detached: the saved Kimi terminal waits for the user", "Saved terminal" in s and len(P.terminals(H, "kimi")) == n, [x for x in s.splitlines() if "terminal" in x.lower()][:12])
    raw = [(x, open(x, "rb").read()) for x in glob.glob(DATA + "/**/*", recursive=True) if os.path.isfile(x) and os.path.getsize(x) < 30e6]
    info("files with the saved output", [x[len(DATA):] for x, b in raw if b"QA498 colored line" in b])
    lines = [x for x in s.splitlines() if "QA498" in x or "+q544e" in x or "[38" in x]; info("terminal text in the accessibility tree", lines)
    if lines: check("detached: the preview has the text and no control sequence", any("QA498 colored line" in x for x in lines) and not any(b in s for b in ("+q544e", "[38:2", "[0m", "]8;;")), lines)
    tab("^Claude term"); time.sleep(8); snap("claude-after-restart"); info("claude terminals", P.terminals(H, "claude"))


def main():
    os.makedirs(O, exist_ok=True); fixtures()
    try: cmd("pkill", "-f", "UserNotificationCenter"); put(DMG); template(); section("messages", messages)
    except Exception as e: traceback.print_exc(); check("the case finished", False, str(e)); snap("error"); log("text on the screen:\n" + text()[:3000])
    c = crashes(); check("no crash report of Halv", not c, c); sweep(); check("the workspace opened", not B.STUCK)
    json.dump(results, open(O + "/results.json", "w"), indent=1, ensure_ascii=False, default=str); bad = [r for r in results if r["ok"] is False]
    print("\nSUMMARY"); [print(" ", {True: "PASS", False: "FAIL", None: "INFO"}[r["ok"]], r["check"]) for r in results]; print("RESULT: %d pass, %d fail" % (sum(r["ok"] is True for r in results), len(bad))); sys.exit(1 if bad else 0)


if __name__ == "__main__": main()
