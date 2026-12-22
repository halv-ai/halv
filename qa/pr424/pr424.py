"""PR 424 QA: route hold, edits during a transfer, failed first send, failed append, reopened queue."""
import base64, json, os, re, shutil, sqlite3, struct, sys, time, zlib
import cases as c
from cases import F, R, T, N, A, BOX, ENTER, CONTROL, RESULTS, check, draft, drain, history, make, order_ok, prompts, queue, ready, run, send, state, ui
from lib import OUT, say

LATE, LAST = "QA424-LATE", "QA424-LAST"
NO_IMAGE = "Agent session conversations do not support image attachments yet."
ROUTE = {"en": "The subscription route was not confirmed. Choose a model before sending again.",
         "pt-BR": "A rota por assinatura não foi confirmada. Escolha um modelo antes de enviar novamente."}
FAILED = {"en": "The first message did not send. The queue waits until you send again.",
          "pt-BR": "A primeira mensagem não foi enviada. A fila espera até você enviar de novo."}
HELD = {"en": "The queue waits until you send again.", "pt-BR": "A fila espera até você enviar de novo."}


def hold_key(): return "halv.chatSubscriptionRouteHold.v1:" + c.CID
def set_ls(a, k, v): a.js("localStorage.setItem(arguments[0],arguments[1])", k, v)
def get_ls(a, k): return a.js("return localStorage.getItem(arguments[0])", k)
def text_count(a, t): return a.js("return document.body.innerText.split(arguments[0]).length-1", t)


def sql(a, *stmts):
    d = sqlite3.connect(a.db_path, timeout=20)
    for s in stmts: d.execute(s)
    d.commit(); d.close()


def slow(a, seconds, trigger):
    """Make one write of the app slow, inside the connection of the app. No other process locks SQLite."""
    q = "with recursive n(x) as (select 1 union all select x+1 from n where x<%d) select max(x) as m from n"
    d = sqlite3.connect(":memory:"); t = time.time(); d.execute(q % 2000000).fetchone(); rows = int(2000000 * seconds / (time.time() - t)); d.close()
    sql(a, "create view qa_wait as " + q % rows, trigger)


def png(rgb):
    raw = b"".join(b"\0" + bytes(rgb) * 32 for _ in range(32))
    ch = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return base64.b64encode(b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", 32, 32, 8, 2, 0, 0, 0)) + ch(b"IDAT", zlib.compress(raw)) + ch(b"IEND", b"")).decode()


def attach(a, name, rgb):
    a.js("""const b=Uint8Array.from(atob(arguments[1]),x=>x.charCodeAt(0));const d=new DataTransfer();
      d.items.add(new File([b],arguments[0],{type:'image/png'}));const i=document.querySelector('input[type=file][accept*="image/png"]');
      i.files=d.files;i.dispatchEvent(new Event('change',{bubbles:true}));""", name, png(rgb))


def pictures(a):
    """Images that wait in the composer."""
    return a.js("""return [...document.querySelectorAll('button[aria-label^="Remove "]')].map(b=>b.getAttribute('aria-label').slice(7)).filter(x=>x.endsWith('.png'))""")


def choose_model(a):
    """Choose a different model of the same group in the Response options dialog."""
    a.click("//button[starts-with(@aria-label,'Response options') or starts-with(@aria-label,'Opções de resposta')]")
    a.until(lambda: a.js("return !!document.querySelector('[role=dialog] select')"), 10, "model select")
    if not getattr(a, "menu_shot", False): a.menu_shot = True; a.shot("model-menu")
    r = a.js("""const s=document.querySelector('[role=dialog] select');const from=s.value;const g=s.selectedOptions[0].parentElement;
      const o=[...g.querySelectorAll('option')].find(o=>o.value!==from&&!o.disabled);if(!o)return [from,null,[...s.options].map(x=>x.value)];
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,o.value);
      s.dispatchEvent(new Event('change',{bubbles:true}));return [from,o.value]""")
    say("model", json.dumps(r)); assert r[1], "no other model"
    time.sleep(.3); a.click(BOX)
    return r


def idle(a, seconds=60): a.until(lambda: not ui(a)["running"], seconds, "idle")


# --- 1 Route not confirmed
def route_retry(lang):
    n = "1 route, Retry (%s)" % lang
    a = make("route-retry-" + lang, [F, T], R); a.start(); ready(a)
    u = ui(a); check(n + ": before the hold the note says the first message failed", u["note"] == FAILED["en"], u)
    set_ls(a, hold_key(), "1"); set_ls(a, "halv.language", lang); time.sleep(4); a.kill(); a.start(); ready(a)
    u = ui(a); a.shot("route-note"); a.dump("route-note")
    check(n + ": the hold is on after the restart", get_ls(a, hold_key()) == "1", get_ls(a, hold_key()))
    check(n + ": the queue note gives the route reason", u["note"] == ROUTE[lang], u)
    send(a); time.sleep(6); st, u = state(a), ui(a); a.shot("route-after-enter")
    check(n + ": Enter keeps the text in the field and in SQLite", u["box"] == R and st["draft"] == R, {"ui": u, "state": st})
    check(n + ": the queue does not change and nothing goes out", st["queue"] == [F, T] and u["queue"] == [F, T] and prompts(a) == [] and st["history"] == [], st)
    check(n + ": the chat also shows the reason", text_count(a, ROUTE[lang]) == 2, text_count(a, ROUTE[lang]))
    choose_model(a); time.sleep(6); st, u = state(a), ui(a); a.shot("model-chosen")
    check(n + ": the model choice removes the hold", get_ls(a, hold_key()) is None, get_ls(a, hold_key()))
    check(n + ": a queue that was not sent again still waits", prompts(a) == [] and u["queue"] == [F, T] and u["box"] == R and u["note"] == FAILED[lang], u)
    send(a); drain(a, n, set(), [F, R, T], [F, R, T]); a.kill()


def released_wait(a, n, release):
    a.until(lambda: prompts(a) == [F], 40, "FIRST at the CLI"); time.sleep(1); release()
    a.shot("first-running"); idle(a); time.sleep(6); st, u = state(a), ui(a); a.shot("released-queue-waits")
    check(n + ": after FIRST the released queue waits", prompts(a) == [F] and st["queue"] == [R, T] and u["queue"] == [R, T], {"ui": u, "state": st, "prompts": prompts(a)})
    check(n + ": the note gives the route reason", u["note"] == ROUTE["en"], u)


def route_released():
    n = "1 route, released queue"
    a = make("route-released", [F, T], R, delay=8); a.start(); ready(a); send(a)
    released_wait(a, n, lambda: set_ls(a, hold_key(), "1")); a.ctl(delay=2)
    send(a, N); time.sleep(5); st, u = state(a), ui(a); a.shot("next-during-hold"); say("NEXT during the hold", json.dumps(st), json.dumps(u))
    check(n + ": a message sent during the hold is kept once and nothing goes out", prompts(a) == [F] and (st["queue"] + [st["draft"]]).count(N) == 1 and (u["queue"] + [u["box"]]).count(N) == 1, {"state": st, "ui": u})
    inbox = u["box"] == N
    choose_model(a); time.sleep(1); a.shot("model-chosen")
    a.until(lambda: len(prompts(a)) >= (3 if inbox else 4) and not queue(a) and not ui(a)["running"], 60, "queue moved alone")
    check(n + ": after the model choice the queue goes out alone and in order", prompts(a) == ([F, R, T] if inbox else [F, R, T, N]), prompts(a))
    if inbox: send(a)
    drain(a, n, set(), [F, R, T, N], [F, R, T, N]); a.kill()


def route_choice_running():
    n = "1 route, model chosen while FIRST runs"
    a = make("route-choice-running", [F, T], R, delay=8); a.start(); ready(a); send(a)
    a.until(lambda: prompts(a) == [F], 40, "FIRST at the CLI"); choose_model(a); a.ctl(delay=2)
    drain(a, n, set(), [F, R, T], [F, R, T]); a.kill()


def route_real():
    """The app itself sets the hold: a subscription conversation whose model choice is not saved."""
    n = "1 route, hold set by the app"
    a = make("route-real", [F, T], R)
    sql(a, "update conversations set subscription_account_id='system'"); a.start(); ready(a)
    sql(a, "create trigger qa_route before update of agent_backend on conversations begin select raise(abort,'QA storage error'); end")
    choose_model(a); time.sleep(2); u = ui(a); a.shot("route-not-saved")
    check(n + ": the refused save leaves the hold on", get_ls(a, hold_key()) == "1", get_ls(a, hold_key()))
    check(n + ": the queue note gives the route reason", u["note"] == ROUTE["en"], u)
    send(a); time.sleep(5); st, u = state(a), ui(a); a.shot("route-after-enter")
    check(n + ": Enter keeps the text and nothing goes out", u["box"] == R and st == {"history": [], "queue": [F, T], "draft": R} and prompts(a) == [], {"ui": u, "state": st})
    sql(a, "drop trigger qa_route"); choose_model(a); time.sleep(3); u = ui(a); a.shot("model-saved")
    check(n + ": the saved model choice removes the hold", get_ls(a, hold_key()) is None and u["note"] == FAILED["en"], {"hold": get_ls(a, hold_key()), "ui": u})
    send(a); drain(a, n, set(), [F, R, T], [F, R, T]); a.kill()


# --- 2 Edits right after Enter
def late(name, mode, before=False, append=False):
    n = "2 " + name
    a = make("late-" + re.sub(r"\W+", "-", name), [F, T], R, delay=14 if append else 3); a.start(); ready(a); sent = R
    if append:
        send(a); a.until(lambda: prompts(a) == [F], 40, "FIRST at the CLI"); time.sleep(1.5); a.keys(BOX, N); sent = N; time.sleep(1.5)
    if before: attach(a, "qa-sent.png", (200, 30, 30)); a.until(lambda: pictures(a) == ["qa-sent.png"], 10, "first image"); time.sleep(.5)
    slow(a, 4, "create trigger qa_slow before insert on held_queues when new.queue like '%" + sent + "%' begin select m from qa_wait; end")
    t0 = time.time(); a.keys(BOX, ENTER)
    if mode in ("text", "both"): a.keys(BOX, " " + LATE)
    if mode == "replace":
        a.js("document.querySelector('textarea[aria-label=\"Message\"]').select()"); a.keys(BOX, LATE)
    if mode in ("image", "both"): attach(a, "qa-late.png", (30, 60, 200))
    time.sleep(.3); u, p = ui(a), pictures(a); saved = sent in queue(a)
    say("during the save, +%.1fs" % (time.time() - t0), json.dumps(u), p); a.shot("during-the-save")
    check(n + ": the edit came before the end of the save", not saved and (LATE in u["box"] or "qa-late.png" in p), {"saved": saved, "ui": u, "images": p})
    a.until(lambda: sent in queue(a) or sent in history(a), 30, "the save ended"); say("save ended, +%.1fs" % (time.time() - t0))
    sql(a, "drop trigger qa_slow"); time.sleep(2.5); st, u, p = state(a), ui(a), pictures(a); a.shot("after-the-save")
    want_text = "" if mode == "image" else LATE; want_pic = ["qa-late.png"] if mode in ("image", "both") else []
    check(n + ": only the new text and image stay in the field", u["box"] == want_text and p == want_pic, {"ui": u, "images": p})
    check(n + ": SQLite keeps only the new text as the draft", st["draft"] == want_text, st)
    a.ctl(delay=2); body = [F, R, T] + ([N] if append else []); go = body[:body.index(sent)] if before else body; left = body[len(go):]
    # A Claude Code conversation refuses images (also on main), so the queue stops at the message with the image.
    a.until(lambda: len(prompts(a)) >= len(go) and queue(a) == left and not ui(a)["running"], 60, "queue moved"); time.sleep(4)
    check(n + ": the sent messages go out once and in order", prompts(a) == go and history(a) == go and queue(a) == left, {"prompts": prompts(a), "state": state(a)})
    u, p = ui(a), pictures(a); a.shot("queue-moved"); check(n + ": the new input is still there after the queue", u["box"] == want_text and p == want_pic, {"ui": u, "images": p})
    if before:
        q = json.loads(a.db("select queue from held_queues")[0][0]); img = {x["text"]: [y.get("name") for y in x.get("attachments") or []] for x in q}
        check(n + ": the first image stays with its own message", img == {m: (["qa-sent.png"] if m == sent else []) for m in left} and NO_IMAGE in a.js("return document.body.innerText"), img)
        a.click("(//button[@aria-label='Remove queued message'])[1]"); time.sleep(1); left = left[1:]
    if want_pic:
        send(a, LATE if mode == "image" else "") if not left else None
        if not left:
            time.sleep(3); u, p = ui(a), pictures(a); a.shot("image-refused")
            check(n + ": the app refuses the image and keeps text and image", u["box"] == LATE and p == want_pic and LATE not in prompts(a) + queue(a), {"ui": u, "images": p})
        a.click("//button[@aria-label='Remove qa-late.png']"); time.sleep(1)
    send(a); want = go + [LATE] + left
    a.until(lambda: len(prompts(a)) >= len(want) and not queue(a) and not ui(a)["running"], 60, "all sent"); time.sleep(4); st = state(a); a.shot("drained")
    check(n + ": then each message goes out once", sorted(prompts(a)) == sorted(want) and st == {"history": prompts(a), "queue": [], "draft": ""}, {"prompts": prompts(a), "state": st})
    a.kill()


# --- 3 The first send fails with NEXT in the queue
def first_fails(name, kill_live=False, **ctl):
    n = "3 first send fails, " + name
    blocked = ctl.pop("refuse", False)
    a = make("fail-" + re.sub(r"\W+", "-", name), [], F, **ctl); a.start(); ready(a)
    if blocked: slow(a, 7, "create trigger qa_first before insert on messages when new.role='user' begin select m from qa_wait; select raise(abort,'QA storage error'); end")
    send(a); a.until(lambda: ui(a)["running"] if blocked else ("prompt #1" if "fail" in ctl else "startup delay") in a.log(), 40, "FIRST pending"); time.sleep(.3 if blocked else 1)
    a.keys(BOX, N); time.sleep(1 if blocked else 1.5); say("NEXT typed", json.dumps(state(a))); a.keys(BOX, ENTER); time.sleep(1)
    u = ui(a); a.shot("next-queued"); check(n + ": NEXT waits in the queue while FIRST runs", u["queue"] == [N] and u["running"], u)
    if kill_live:
        k = sqlite3.connect(a.db_path, timeout=20); p = a.pids(); end = time.time() + 40
        while time.time() < end:
            r = k.execute("select queue from held_queues").fetchone()
            if r and N in r[0]: break
        for x in p: os.kill(x, 9)
        k.close(); a.end(); say("killed when SQLite first has the held queue")
    else:
        a.until(lambda: not ui(a)["running"] and N in queue(a), 60, "FIRST failed"); time.sleep(4)
        st, u = state(a), ui(a); a.shot("first-failed")
        check(n + ": NEXT is only in the queue, FIRST is back in the field", st["queue"] == [N] and st["draft"] == F and u["queue"] == [N] and u["box"] == F, {"state": st, "ui": u})
        say("note", u["note"]); a.kill()
    st = state(a); say("STATE after SIGKILL", json.dumps(st))
    check(n + ": after SIGKILL SQLite has NEXT only in the queue", st["queue"].count(N) == 1 and N not in (st["draft"] or "") and N not in st["history"], st)
    a.ctl(startup=None, delay=None, fail=None, startfail=None)
    if blocked: sql(a, "drop trigger qa_first")
    old = c.cli_pids(a); a.start(); ready(a); time.sleep(8); st, u = state(a), ui(a); a.shot("reopened")
    check(n + ": the reopened app shows NEXT only in the queue", u["queue"].count(N) == 1 and N not in (u["box"] or "") and u["queue"] == st["queue"] and u["box"] == st["draft"], {"ui": u, "state": st})
    check(n + ": no automatic send", prompts(a, old) == [], prompts(a, old)); say("note", u["note"])
    h = st["history"]
    if u["box"] == F: send(a); drain(a, n, old, [F, N], h + [F, N])
    else: say("INFO the field after SIGKILL", json.dumps(u)); send(a, A); time.sleep(12); say("INFO after a new send", prompts(a, old), json.dumps(state(a))); check(n + ": NEXT goes out once", prompts(a, old).count(N) == 1, prompts(a, old))
    a.kill()


# --- 4 NEXT is not saved, then sent again
def next_fails(name, tail=False, late_resend=False, times=1, restart=False):
    n = "4 NEXT not saved, " + name
    body = [F, R] + ([T] if tail else [])
    a = make("next-" + re.sub(r"\W+", "-", name), [F] + ([T] if tail else []), R, delay=20); a.start(); ready(a); send(a)
    a.until(lambda: prompts(a) == [F], 40, "FIRST at the CLI"); time.sleep(1)
    sql(a, "create trigger qa_next before insert on held_queues when new.queue like '%" + N + "%' begin select raise(abort,'QA storage error'); end")
    a.keys(BOX, N)
    for i in range(times):
        a.keys(BOX, ENTER); time.sleep(2); st, u = state(a), ui(a); a.shot("next-refused-%d" % (i + 1))
        check(n + ": refused save %d keeps NEXT in the field only" % (i + 1), u["box"] == N and N not in u["queue"] and N not in st["queue"], {"ui": u, "state": st})
    sql(a, "drop trigger qa_next")
    if late_resend or restart:
        idle(a); time.sleep(5); st, u = state(a), ui(a); a.shot("first-ended")
        check(n + ": the queue waits after FIRST and says so", prompts(a) == [F] and u["queue"] == body[1:] and u["box"] == N and u["note"] == HELD["en"], {"ui": u, "state": st, "prompts": prompts(a)})
    a.ctl(delay=2)
    if restart:
        old = c.cli_pids(a); a.kill(); a.start(); ready(a); time.sleep(6); st, u = state(a), ui(a); a.shot("reopened")
        check(n + ": the reopened app keeps all, sends nothing", order_ok(st, body + [N]) and u["box"] == N and u["queue"] == body[1:] and u["note"] == HELD["en"] and prompts(a, old) == [], {"ui": u, "state": st})
        send(a); time.sleep(3); a.until(lambda: not queue(a) and not ui(a)["running"], 60, "drained"); time.sleep(3)
        say("INFO order after the restart", prompts(a), json.dumps(state(a)))
        check(n + ": after the restart each message goes out once", sorted(prompts(a)) == sorted(body + [N]) and sorted(history(a)) == sorted(body + [N]), prompts(a)); a.kill(); return
    a.keys(BOX, ENTER); time.sleep(1.5); a.shot("next-again"); say("NEXT again", json.dumps(state(a)), json.dumps(ui(a)))
    send(a, LAST); time.sleep(1); a.shot("last")
    want = body + [N, LAST]; drain(a, n, set(), want, want); a.kill()


# --- 5 Reopen with a queue and history
def reopened(lang):
    n = "5 reopened queue with history (%s)" % lang
    a = make("reopen-" + lang, [F, T], R, delay=60); a.start(); ready(a); set_ls(a, "halv.language", lang); send(a)
    a.until(lambda: F in history(a) and prompts(a) == [F], 40, "FIRST in the history"); time.sleep(5); a.kill()
    st0 = state(a); check(n + ": SQLite has FIRST in the history and a queue", st0 == {"history": [F], "queue": [R, T], "draft": ""}, st0)
    old = c.cli_pids(a); a.ctl(delay=2); a.start(); ready(a); time.sleep(10); st, u = state(a), ui(a); a.shot("reopened"); a.dump("reopened")
    check(n + ": the note says that the queue waits", u["note"] == HELD[lang], u)
    check(n + ": the note does not blame the first message", text_count(a, FAILED[lang]) == 0, text_count(a, FAILED[lang]))
    check(n + ": nothing goes out alone", st == st0 and prompts(a, old) == [] and u["queue"] == [R, T], st)
    send(a, A); drain(a, n, old, [A, R, T], [F, A, R, T]); a.kill()


if __name__ == "__main__":
    c.template()
    plan = [(route_retry, "en"), (route_retry, "pt-BR"), (route_released,), (route_choice_running,), (route_real,),
            (late, "Retry, text", "text"), (late, "Retry, replaced text", "replace"), (late, "Retry, image", "image"),
            (late, "Retry with an image, text and image", "both", True), (late, "NEXT, text and image", "both", True, True),
            (first_fails, "CLI does not start"), (first_fails, "message not saved"), (first_fails, "CLI reports an error"), (first_fails, "SIGKILL at the failure"),
            (next_fails, "sent again while FIRST runs"), (next_fails, "sent again after FIRST", True, True), (next_fails, "refused twice", True, False, 2), (next_fails, "restart", False, False, 1, True),
            (reopened, "en"), (reopened, "pt-BR")]
    ctl = {"CLI does not start": dict(startup=9, startfail=True), "message not saved": dict(refuse=True),
           "CLI reports an error": dict(delay=9, fail=True), "SIGKILL at the failure": dict(startup=9, startfail=True, kill_live=True)}
    only = os.environ.get("ONLY")
    for p in plan:
        if only and not re.search(only, p[0].__name__ + " " + str(p[1:])): continue
        if p[0] is first_fails:
            fn = lambda name: first_fails(name, **ctl[name]); fn.__name__ = "first_fails"; run(fn, p[1])
        else: run(*p)
    c.finish()
