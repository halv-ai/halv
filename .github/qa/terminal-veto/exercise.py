import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

bundle, evidence = [Path(value).resolve() for value in sys.argv[1:]]
fixtures = Path(__file__).resolve().parent


def exercise(direction, cli):
    output = evidence / direction
    output.mkdir()
    with tempfile.TemporaryDirectory(prefix='q370-', dir='/private/tmp') as temporary:
        root = Path(temporary)
        home, stubs, work, tmp = [root / item for item in ('h', 'b', 'w', 't')]
        for directory in (home, stubs, work, tmp):
            directory.mkdir()
        for name in ('claude', 'codex', 'security', 'open', 'gemini', 'kimi'):
            shutil.copy2(cli, stubs / name)
        data = home / 'Library/Application Support/ai.halv.q370'
        data.mkdir(parents=True)
        (data / 'preferences.json').write_text('{"headroomEnabled":false,"autoContinueAtUsageLimit":false}')
        (work / 'history.jsonl').write_text('{"role":"user","text":"QA370-CONTEXT-MUST-NOT-SEND"}\n')
        policy = root / 'offline.sb'
        policy.write_text(f'''(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (local unix-socket) (remote unix-socket))
(deny file-read-data (subpath {json.dumps(str(Path.home()))}))
(allow file-read-data (subpath {json.dumps(str(bundle))}))
(deny file-write*)
(allow file-write* (subpath {json.dumps(str(root))}) (literal "/dev/null") (literal "/dev/ptmx") (regex #"^/dev/tty[s0-9]"))
(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer"))
(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/security") (literal "/opt/homebrew/bin/codex") (literal "/opt/homebrew/bin/claude") (literal "/usr/local/bin/codex") (literal "/usr/local/bin/claude"))
''')
        shutil.copyfile(policy, output / 'offline.sb')
        environment = {'HOME': str(home), 'CFFIXED_USER_HOME': str(home), 'TMPDIR': str(tmp) + '/',
                       'PATH': f'{stubs}:/usr/bin:/bin', 'SHELL': '/bin/sh', 'TERM': 'xterm-256color',
                       'LANG': 'en_US.UTF-8', 'USER': 'qa', 'BROWSER': '/usr/bin/false',
                       'HALV_QA_TERMINAL_VETO': direction}
        app_log = output / 'app.log'
        cmd = ['/usr/bin/sandbox-exec', '-f', str(policy), str(bundle / 'Contents/MacOS/halv')]
        try:
            with app_log.open('wb') as stream:
                app = subprocess.run(cmd, cwd=work, env=environment, stdout=stream,
                                     stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, timeout=45, check=False)
        finally:
            if (work / 'pty-events.txt').exists():
                shutil.copyfile(work / 'pty-events.txt', output / 'pty-events.txt')
        logs = app_log.read_text(errors='replace').splitlines()
        records = [json.loads(line.removeprefix('QA370_RESULT ')) for line in logs if line.startswith('QA370_RESULT ')]
        if app.returncode != 0 or len(records) != 1:
            raise RuntimeError(f'Native app returned {app.returncode}: ' + '\n'.join(logs[-20:]))
        result = records[0]
        assert result['direction'] == direction and result['destinationPrepares'] == 0
        assert result['sameHistoryAndScrollback'] and result['sourcePTYResponded']
        events = (output / 'pty-events.txt').read_text().splitlines()
        assert len(events) == 2, events
        source = direction.split('-to-')[0]
        launch = events[0].split(maxsplit=3)
        ack = events[1].split(maxsplit=3)
        assert launch[:2] == ['launch', source] and launch[3] == '0', events
        assert ack == ['input', source, launch[2], 'qa370-pty-alive'], events
        result.update(destinationLaunches=0, contextDeliveries=0, fixturePID=int(launch[2]), ptyEvents=events)
        (output / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
        print(f'{direction}: PASS', flush=True)


failures = []
with tempfile.TemporaryDirectory(prefix='q370-fixture-') as temporary:
    cli = Path(temporary) / 'fake-cli'
    subprocess.run(['xcrun', 'clang', '-Wall', '-Wextra', '-Werror', str(fixtures / 'fake-cli.c'), '-o', str(cli)], check=True)
    for direction in ('claude-to-codex', 'codex-to-claude'):
        try:
            exercise(direction, cli)
        except Exception as error:
            failures.append(direction)
            message = f'{type(error).__name__}: {error}'
            (evidence / direction / 'failure.txt').write_text(message + '\n')
            print(f'{direction}: {message}', file=sys.stderr, flush=True)
if failures:
    sys.exit(1)
