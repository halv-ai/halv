"""QA of PR #501: the returned draft stays saved when the database unlocks while the save of the empty composer is running.

Real Linux app, fake CLI. Another process holds the write lock with BEGIN IMMEDIATE. The time T of one refused save is measured first.
Then FIRST is saved, the lock starts, FIRST is edited and restored, Send, FIRST is edited and restored again. The lock ends between 2T and 3T after Send.
Nothing more is typed. The app closes 2 s after the text is back. FIRST must be in the composer after the restart."""
import lib, locked_draft as ld
from locked_draft import *

HOLDS = (2.15, 2.5, 2.85); T = []
DRAFT = "select draft from conversations where id=?"


def edit_and_restore(h, row, name, text):
    x11.type("x"); time.sleep(.15); row[name] = [h.js("return q.box().value")]; x11.key(BACKSPACE); time.sleep(.15); row[name].append(h.js("return q.box().value")); return row[name] == [text + "x", text]


def measure(h):
    """The time of one refused draft save, with no Send. The app starts the save 0.3 s after the last key."""
    a = h.a; s = tok("s", "p"); row, bad, note = make(h, "T", "ongoing", "one refused draft save"); open_kind(h, "ongoing", saved=s + " measure"); x11_focus(h); trace(h)
    with held(a) as lock:
        t = time.time(); x11.type("x"); a.until(lambda: LOCKED in a.text().lower(), 60, "the refused draft save"); row["T_s"] = round(time.time() - t - .3, 2); a.shot(s + "-T")
    row["lock_s"] = lock["for"]; T.append(row["T_s"]); row["result"] = "T = %s s" % row["T_s"]; time.sleep(3); h.fill("", clear=True); time.sleep(1); done(h, row)


def returned(h, ratio):
    a = h.a; s = tok("s", "p"); text = s + " first"; hold = round(ratio * T[0], 2); row, bad, note = make(h, "1", "ongoing", "lock ends %s T after Send" % ratio)
    open_kind(h, "ongoing", saved=text); cid = conv(a, s); x11_focus(h); trace(h); row["saved_before"] = a.db(DRAFT, cid)[0][0]; seen = []
    def sample():
        d = a.db(DRAFT, cid)[0][0]
        if not seen or seen[-1][1] != d: seen.append([round(time.time() - sent, 2), d])
    with held(a) as lock:
        ok = edit_and_restore(h, row, "before_send", text); sent = time.time(); x11.key(RETURN); time.sleep(.5); ok = edit_and_restore(h, row, "during_the_wait", text) and ok
        while time.time() - sent < hold: sample(); time.sleep(.05)
        row["at_unlock"] = h.ui(); lock["free"](); row["unlock_after_send_s"] = round(time.time() - sent, 2)
    row["lock_s"] = lock["for"]; end = time.time() + 25; back = None
    while time.time() < end:
        sample(); u = h.ui()
        if u["box"] == text and u["label"] == "Send message" and LOCKED in a.text().lower(): back = back or time.time()
        else: back = None
        if back and time.time() - back > 2: break
        time.sleep(.05)
    row["saved_draft_over_time"] = seen; w, u = look(h, s); a.shot(s + "-refused"); row["refused"] = [w, u]; row["trace"] = traced(h)[1]
    if not ok or row["saved_before"] != text: bad("GAP: before Send %r, during the wait %r, saved %r" % (row["before_send"], row["during_the_wait"], row["saved_before"]))
    if not 2 <= row["unlock_after_send_s"] / T[0] <= 3: bad("GAP: the lock ended at %.2f T" % (row["unlock_after_send_s"] / T[0]))
    if not u["error"]: bad("GAP: no refusal seen")
    if u["box"] != text or once(w[s]) != 1 or w[s]["cli"]: bad("refused: the text is not once in the composer: %r %s" % (u["box"], w[s]))
    if w[s]["draft_db"] != 1: bad("refused: the saved draft does not have the text: %s" % w[s])
    row["reopened_by"] = reopen(h, cid); w, u = look(h, s); a.shot(s + "-reopened"); row["reopened"] = [w, u]
    if u["box"] == text: row["result"] = "TEXT BACK"; deliver(h, row, cid, (s,))
    else: row["result"] = "LOST"; bad("LOST: the composer has %r after the restart, %s" % (u["box"], w[s]))
    done(h, row)


def g_returned(h):
    guard(h, measure)
    if T: [guard(h, returned, r) for r in HOLDS]


ld.GROUPS["returned"] = g_returned
if __name__ == "__main__": ld.main()
