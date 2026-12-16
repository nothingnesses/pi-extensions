"""End-to-end rehearsal with synthetic conversations, private sockets and no model credentials."""

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import pty
import select
import shlex
import signal
import subprocess
import sys
import tempfile
import termios
import threading
import time


launcher, engine, pi, zellij = sys.argv[1:]
os.umask(0o077)
box = Path(tempfile.mkdtemp(prefix='piw-', dir='/tmp'))
state = box / 'state'
for name in ('home', 'runtime', 'sockets', 'parent'):
    (box / name).mkdir(mode=0o700)
env = dict(HOME=str(box / 'home'), PATH='/run/current-system/sw/bin', XDG_RUNTIME_DIR=str(box / 'runtime'),
           ZELLIJ_SOCKET_DIR=str(box / 'sockets'), SHELL='/bin/sh', TERM='xterm-256color', LANG='C.UTF-8')
base = [launcher, '--state', str(state)]


def call(args, *, ok=True, timeout=40, **kw):
    r = subprocess.run(args, env=env, cwd=box, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, timeout=timeout, **kw)
    if (r.returncode == 0) != ok:
        raise AssertionError((args, r.returncode, r.stderr.decode()[-1500:]))
    return r.stdout.decode().strip()


def until(fn, seconds=10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = fn()
        if value:
            return value
        time.sleep(0.1)
    raise AssertionError(f'Timed out: {fn.__name__}')


def lines(result):
    file = Path(result['file'])
    data = file.read_bytes()
    assert file.stat().st_mode & 0o777 == 0o600 and hashlib.sha256(data).hexdigest() == result['sha256']
    return data.decode().splitlines()


def receipt(turn, text):
    return f'Offline receipt {turn}: {hashlib.sha256(text.encode()).hexdigest()[:10]}'


@contextmanager
def terminal(args):
    pid, fd = pty.fork()
    if not pid:
        try:
            os.chdir(box)
            termios.tcsetwinsize(0, (40, 120))
            os.execve(args[0], args, env)
        finally:
            os._exit(1)

    def drain():
        try:
            while os.read(fd, 65536):
                pass
        except OSError:
            pass

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    try:
        yield lambda value: os.write(fd, value)
    finally:
        if not os.waitpid(pid, os.WNOHANG)[0]:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        reader.join(2)
        os.close(fd)


@contextmanager
def fresh_parent():
    home = str(box / 'parent')
    argv = [pi, '--mode', 'rpc', '--offline', '--no-session', '--no-extensions', '--no-skills',
            '--no-mcp', '--no-context-files', '--no-approve', '--name', 'reconnect-test']
    with (box / 'parent.log').open('wb') as log:
        p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, bufsize=0,
                             cwd=home, env=dict(env, PI_CODING_AGENT_DIR=home + '/agent', PI_OFFLINE='1'))
        sequence = 0

        def rpc(kind, **fields):
            nonlocal sequence
            sequence += 1
            key = str(sequence)
            p.stdin.write(json.dumps(dict(fields, id=key, type=kind)).encode() + b'\n')
            while select.select([p.stdout], [], [], 20)[0]:
                event = json.loads(p.stdout.readline())
                if event.get('type') == 'response' and event.get('id') == key:
                    assert event['success'], event
                    return event['data']
            raise AssertionError(f'No RPC response to {kind}')

        def command(*args):
            result = rpc('bash', command=shlex.join([*base, *args]), excludeFromContext=True)
            assert result['exitCode'] == 0, result
            return json.loads(result['output'])

        try:
            who = rpc('get_state')
            assert who['messageCount'] == 0
            yield who['sessionId'], command
        finally:
            p.stdin.close()
            try:
                p.wait(timeout=8)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
            p.stdout.close()


def check(run):
    names = ('alpha', 'beta')
    directory = state / run
    machine = [engine, '--state-dir', str(directory / 'v'), 'machine']

    def guest(name, *cmd):
        return call([*machine, 'exec', '--name', name, '--timeout', '15s', '--', *cmd])

    def workers(*args):
        return json.loads(call([*base, *args], timeout=240))

    def clients():
        return call([zellij, '--session', run, 'action', 'list-clients']).splitlines()[1:]

    first = {}
    try:
        for name in names:
            info = workers('start', run, name, '--fixture', '--brief', f'Synthetic {name} brief.')
            assert info['tab'] == name
            first[name] = lines(workers('collect', run, name))
            assert len(first[name]) == 1 and first[name][0].startswith('Offline receipt 1: ')
        assert first['alpha'] != first['beta']
        assert all(not m['network'] for m in json.loads(call([*machine, 'ls', '--json'])))
        for name in names:
            assert guest(name, '/bin/sh', '-ec', 'test ! -S /nix/var/nix/daemon-socket/socket && test -z "${DISPLAY-}${WAYLAND_DISPLAY-}${SSH_AUTH_SOCK-}" && id -u') == '1000'
        guest('alpha', '/bin/touch', '/workspace/alpha-only')
        guest('beta', '/bin/test', '!', '-e', '/workspace/alpha-only')
        assert guest('alpha', '/bin/sh', '-ec', 'nix shell --offline nixpkgs#hello -c hello; nix run --offline nixpkgs#hello -- --version | head -1') == 'Hello, world!\nhello (GNU Hello) 2.12.3'
        call([*base, 'start', run, 'third', '--fixture', '--brief', 'Synthetic third brief.'], ok=False)
        call([*base, 'send', run, '../alpha', 'Wrong path'], ok=False)
        call([*base, 'send', run, 'alpha', '!touch unsafe'], ok=False)

        status = workers('list', run)
        assert [s['worker'] for s in status] == list(names) and all(s['livePane'] and s['vm'] == 'running' for s in status)
        ids = {s['worker']: f'terminal_{s["pane"]}' for s in status}
        timed = 'Timed fixture step'
        correction = 'Correction: use amber.'
        workers('send', run, 'beta', timed)
        busy = lambda: guest('beta', '/bin/sh', '-c', 'test ! -e /workspace/.fixture-busy || echo busy') == 'busy'
        until(busy)
        with terminal([*base, 'attach', run, 'beta']) as key:
            until(clients)
            key(b'\x1b2')
            until(lambda: clients()[0].split()[1] == ids['beta'])
            call([*base, 'send', run, 'alpha', 'Do not send this'], ok=False)
            key(b'\x1b1')
            until(lambda: clients()[0].split()[1] == ids['alpha'])
            key(b'\x1b[200~' + correction.encode() + b'\x1b[201~')
            key(b'\r')
            alpha = first['alpha'] + [receipt(2, correction)]
            until(lambda: guest('alpha', '/bin/cat', '/workspace/result.md').splitlines() == alpha)
            assert busy(), 'The other worker did not remain active through the correction.'
            key(b'\x1bd')
            until(lambda: not clients())
        beta = first['beta'] + [receipt(2, timed)]
        until(lambda: lines(workers('collect', run, 'beta')) == beta, 18)
        print('Verified tab selection, a targeted correction and overlapping guest work.', flush=True)

        with fresh_parent() as (session, recover):
            runs = recover('list')
            current = recover('list', run)
            assert runs == [run] and current == status, (runs, current, status)
            fresh = 'Fresh parent check'
            recover('send', run, 'alpha', fresh)
            alpha.append(receipt(3, fresh))
            until(lambda: lines(recover('collect', run, 'alpha')) == alpha)
            recovered = {name: recover('collect', run, name) for name in names}
            assert lines(recovered['alpha']) == alpha and lines(recovered['beta']) == beta
        print(f'Fresh Pi session {session} recovered both conversations and results.', flush=True)
        for name in names:
            workers('stop', run, name)
            assert workers('collect', run, name) == recovered[name]
            call([*base, 'remove', run, name, '--reviewed', '0' * 64], ok=False)
            workers('remove', run, name, '--reviewed', recovered[name]['sha256'])
        final = workers('list', run)
        assert all(s['state'] == 'removed' and not s['livePane'] and s['vm'] is None for s in final)
        assert not (directory / 'v').exists() and not (directory / 'local').exists()
        (box / 'report.json').write_text(json.dumps(dict(run=run, parent=session, results=recovered, final=final), indent=2) + '\n')
    finally:
        for name in names:
            f = directory / 'workers' / name / 'record.json'
            if f.exists() and json.loads(f.read_text())['state'] != 'removed':
                workers('stop', run, name)
                workers('remove', run, name, '--discard')


if __name__ == '__main__':
    print(f'Private rehearsal state: {box}', flush=True)
    check(call([*base, 'new']))
    print(f'Passed. No guest remains. Report: {box}/report.json')
