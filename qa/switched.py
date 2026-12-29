"""PR #488: judges a change of conversation right after the second Enter. Used by the macOS and the Linux driver."""
import pairs


def judge(a, b, q1, q2, other, queues, drafts, box_b, queue_b):
    """queues, drafts: {conversation id: exact texts / text} in SQLite. a, b: ids. Returns (result, problems).
    LATE ENTER is known and allowed: Enter came during the save, and the second text stays whole as the draft of A."""
    bad = []; T1, T2 = pairs.text(q1), pairs.text(q2); qa = queues.get(a, []); da = drafts.get(a) or ""
    if box_b != other: bad.append("the composer of B has %r" % box_b)
    if (drafts.get(b) or "") != other: bad.append("the draft of B on disk is %r" % drafts.get(b))
    if queue_b or queues.get(b): bad.append("B has a queue: %s %s" % (queue_b, queues.get(b)))
    for c, d in drafts.items():
        if c not in (a, b) and d and (q1 in d or q2 in d): bad.append("conversation %s has the text %r" % (c, d))
    r = pairs.judge(q1, q2, qa, da, []); return r, bad + ([] if r in (pairs.OK, pairs.LATE) else [r])


if __name__ == "__main__":
    A, B = pairs.text("xbp"), pairs.text("xcp"); j = lambda q, d, box="o", qb=(): judge("a", "b", "xbp", "xcp", "o", q, d, box, list(qb))
    assert j({"a": [A, B]}, {"a": "", "b": "o"}) == (pairs.OK, []); assert j({"a": [A]}, {"a": B, "b": "o"}) == (pairs.LATE, [])
    assert j({"a": [A, A + B]}, {"b": "o"})[1]; assert j({"a": [A, B]}, {"b": "o" + B}, "o" + B)[1]; assert j({"a": [A]}, {"b": "o"})[1]; assert j({"a": [A], "b": [B]}, {"b": "o"})[1]; print("self-test passed")
