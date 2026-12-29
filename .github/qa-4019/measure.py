"""Repeats the process identity tests of two builds and counts the failures."""
import collections, os, subprocess, sys, time

before, after = sys.argv[1:3]
MODULE = "exec::process_tree::tests::"
CLEANUP = MODULE + "cleanup_leaves_a_process_whose_identity_does_not_match_the_record"
GUARD = MODULE + "identity_guard_refuses_a_pid_with_another_start_time"
TAG = MODULE + "tag_finds_a_detached_daemon_that_no_sample_saw"


def once(binary, test, env, wrap=()):
    run = subprocess.run(
        [*wrap, binary, "--exact", test, "--nocapture"],
        env={**os.environ, **env}, capture_output=True, text=True, timeout=120,
    )
    out = run.stdout + run.stderr
    if "running 1 test" not in out:
        return "did not run: " + out[-200:]
    if run.returncode == 0:
        return "skipped" if "skipped" in out else "ok"
    lines = out.splitlines()
    for i, line in enumerate(lines):
        if "panicked at" in line:
            return "FAILED " + " ".join(lines[i : i + 2])[-160:]
    return "FAILED exit %s" % run.returncode


def repeat(label, binary, test, count, env={}, wrap=(), limit=420):
    start, seen = time.time(), collections.Counter()
    for _ in range(count):
        seen[once(binary, test, env, wrap)] += 1
        if time.time() - start > limit:
            break
    print("QA4019 %s runs=%d seconds=%d %s" % (label, sum(seen.values()), time.time() - start, dict(seen)), flush=True)
    return seen


# A fixed delay before the read shows the cause without chance.
for delay in ("0", "2", "5", "20", "100"):
    for name, binary in (("before", before), ("after", after)):
        repeat("cleanup %s delay=%sms" % (name, delay), binary, CLEANUP, 20, {"QA_READ_DELAY_MS": delay})
repeat("guard after delay=100ms", after, GUARD, 20, {"QA_READ_DELAY_MS": "100"})
for hold in ("0", "0.5"):
    for delay in ("2", "5", "10", "20", "40", "80", "160", "320"):
        repeat("tag hold=%s delay=%sms" % (hold, delay), after, TAG, 10, {"QA_READ_DELAY_MS": delay, "QA_PARENT_HOLD": hold})
outer = ("/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)")
repeat("tag inside another sandbox", after, TAG, 100, wrap=outer)
for delay in ("2", "5", "10", "20"):
    repeat("tag inside another sandbox delay=%sms" % delay, after, TAG, 10, {"QA_READ_DELAY_MS": delay}, outer)

bad = 0
for loaded in (False, True):
    load = [subprocess.Popen(["/usr/bin/yes"], stdout=subprocess.DEVNULL) for _ in range(4 * os.cpu_count())] if loaded else []
    word = "loaded" if loaded else "idle"
    try:
        repeat("cleanup before %s" % word, before, CLEANUP, 1500)
        seen = repeat("cleanup after %s" % word, after, CLEANUP, 1500)
        bad += sum(seen.values()) - seen["ok"]
        repeat("guard after %s" % word, after, GUARD, 300)
        repeat("tag after %s" % word, after, TAG, 300)
    finally:
        for child in load:
            child.kill()
            child.wait()
sys.exit(1 if bad else 0)
