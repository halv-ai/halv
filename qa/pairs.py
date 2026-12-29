"""PR #488: what one queue setup shows. Used by the macOS and the Linux driver. Nothing here reads the app."""
OK, REPEATED, LATE, STEERED, LOST, OTHER = "OK", "REPEATED", "LATE ENTER", "STEERED", "LOST", "OTHER"


def text(tok): return "queued " + tok


def judge(q1, q2, queue, box, early):
    """queue: exact texts in SQLite. box: text of the composer. early: tokens that the CLI had before the first answer ended.
    LATE ENTER is known and allowed: Enter came during the save, and the second text waits whole in the composer."""
    box = box or ""; places = queue + [box]
    if any(q1 in x and q2 in x for x in places) or any(sum(x.count(q) for x in places) > 1 for q in (q1, q2)): return REPEATED
    if q1 in early or q2 in early: return STEERED
    if queue == [text(q1), text(q2)] and not box: return OK
    if queue == [text(q1)] and box == text(q2): return LATE
    if any(not any(q in x for x in places) for q in (q1, q2)): return LOST
    return OTHER


def delivery(first, toks, history, prompts):
    """history: exact user messages of the conversation after `first`. prompts: CLI prompt events, in order."""
    bad = []; mine = [e for e in prompts if any(t in e.get("tokens", []) or t in e.get("text", "") for t in toks)]
    if history != [text(t) for t in toks]: bad.append("history: %s" % history)
    if [e["token"] for e in mine] != list(toks): bad.append("CLI order: %s" % [e["token"] for e in mine])
    for e in mine:
        if sum(e.get("text", "").count(t) for t in toks) != 1: bad.append("CLI text: %r" % e["text"][-200:])
    return bad


def summary(rows):
    out = {}
    for r in rows: out.setdefault(r["group"], {}).setdefault(r["result"], []).append(r["id"])
    return {g: {k: len(v) for k, v in x.items()} for g, x in out.items()}


if __name__ == "__main__":
    a, b = "qa3848ln01bp", "qa3848ln01cp"; A, B = text(a), text(b)
    for want, got in ((OK, judge(a, b, [A, B], "", [])), (REPEATED, judge(a, b, [A, A + B], "", [])), (REPEATED, judge(a, b, [A], A + B, [])), (REPEATED, judge(a, b, [A], A, [])), (LATE, judge(a, b, [A], B, [])), (STEERED, judge(a, b, [A], "", [b])), (LOST, judge(a, b, [A], "", [])), (OTHER, judge(a, b, [A, "queued x " + b], "", []))): assert want == got, (want, got)
    ev = lambda t, x: dict(token=t, tokens=[t], text=x)
    assert not delivery("m", (a, b), [A, B], [ev(a, A), ev(b, B)]); assert delivery("m", (a, b), [A, B], [ev(b, B), ev(a, A)]); assert delivery("m", (a, b), [A, A + B], [ev(a, A), dict(token=b, tokens=[a + "queued", b], text=A + B)]); print("self-test passed")
