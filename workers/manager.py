"""Manage offline Pi rehearsal guests and their host Zellij panes."""

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import secrets
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import termios
import threading
import time


LIMIT = 2
RESULT_LIMIT = 64 * 1024
INITIAL = 'Offline worker check'
RUN = r'pw-[0-9a-f]{12}'
NAME = r'[a-z][a-z0-9-]{0,19}'


class Error(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Error(message)


def identifier(pattern, value):
    require(re.fullmatch(pattern, value), 'Invalid run or worker name.')
    return value


def private(path, create=False):
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            f'Expected a private directory owned by this user: {path}')
    return path


def save(path, obj):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(json.dumps(obj, sort_keys=True).encode() + b'\n')
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def cmd(args, *, env=None, cwd=None, timeout=25, check=True):
    result = subprocess.run(args, env=env, cwd=cwd, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if check and result.returncode:
        raise Error(f'{Path(args[0]).name} exited {result.returncode}: ' +
                    (result.stderr or result.stdout)[-1800:].decode(errors='replace').strip())
    return result


def guest_env(run):
    base = private(run / 'local', True)
    env = {k: str(private(base / v, True)) for k, v in (
        ('HOME', 'home'), ('TMPDIR', 'tmp'), ('XDG_RUNTIME_DIR', 'run'), ('XDG_CACHE_HOME', 'cache'))}
    return dict(env, PATH='/run/current-system/sw/bin', TERM='xterm-256color', LANG='C', SMOLVM_IMAGE_SEEDS='0')


def vm_command(run):
    return [os.environ['PI_WORKER_SMOLVM'], '--state-dir', str(run / 'v'), 'machine']


def vm(run, *args, **kwargs):
    return cmd([*vm_command(run), *args], env=guest_env(run), cwd=run, **kwargs)


def machines(run):
    if not (run / 'v').exists():
        return {}
    return {m['name']: m['state'] for m in json.loads(vm(run, 'ls', '--json').stdout)}


def zellij_env():
    keys = ('HOME', 'PATH', 'TERM', 'LANG', 'XDG_RUNTIME_DIR', 'ZELLIJ_SOCKET_DIR', 'XDG_DATA_HOME', 'XDG_CACHE_HOME')
    return {k: os.environ[k] for k in keys if k in os.environ}


def zellij(*args, **kwargs):
    return cmd(['zellij', *args], env=zellij_env(), **kwargs)


def clients(run):
    rows = zellij('--session', run.name, 'action', 'list-clients').stdout.splitlines()
    require(rows and rows[0].startswith(b'CLIENT_ID'), 'Could not check attached Zellij clients.')
    return rows[1:]


@contextmanager
def tab_client(run):
    # Zellij 0.45 needs a client with a viewport to create a second tab.
    require(not clients(run), 'Detach from this rehearsal before the launcher creates another tab.')
    pid, master = pty.fork()
    if not pid:
        try:
            termios.tcsetwinsize(0, (40, 120))
            os.execvpe('zellij', ['zellij', 'attach', run.name], dict(zellij_env(), TERM='xterm-256color'))
        finally:
            os._exit(1)

    def drain():
        try:
            while os.read(master, 65536):
                pass
        except OSError:
            pass

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    try:
        for _ in range(60):
            if clients(run):
                break
            time.sleep(0.1)
        else:
            raise Error('Zellij did not attach the temporary client.')
        yield
    finally:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
        reader.join(2)
        os.close(master)


def sessions():
    result = zellij('list-sessions', '--short', '--no-formatting', check=False)
    require(result.returncode == 0 or b'no active zellij sessions' in (result.stderr + result.stdout).lower(),
            'Could not check existing Zellij sessions.')
    return set(result.stdout.decode().splitlines())


def panes(run):
    response = zellij('--session', run.name, 'action', 'list-panes', '--all', '--json').stdout
    try:
        return json.loads(response)
    except ValueError as exc:
        raise Error('Zellij did not return a pane list.') from exc


def find_pane(rows, worker):
    matches = [p for p in rows if not p['is_plugin'] and not p['exited'] and p['terminal_command'] == str(worker / 'console')]
    require(len(matches) == 1, f'No unique live Pi pane for {worker.name}.')
    return matches[0]


def records(run):
    return sorted((run / 'workers').glob('*/record.json'))


def record(worker):
    private(worker)
    return json.loads((worker / 'record.json').read_text())


def verified_pane(rows, worker, data):
    pane = find_pane(rows, worker)
    require((pane['id'], pane['tab_id'], pane['tab_name']) == (data.get('pane'), data.get('tab'), worker.name)
            and f' - offline-{worker.name} - ' in pane['title'], 'The saved Pi pane or tab changed.')
    return pane


def running_pane(run, worker):
    data = record(worker)
    require(data['state'] == 'ready' and machines(run).get(worker.name) == 'running', 'The worker is not running.')
    return verified_pane(panes(run), worker, data)


def status(run):
    states = machines(run)
    rows = panes(run) if 'running' in states.values() and run.name in sessions() else []
    result = []
    for path in records(run):
        worker = path.parent
        data = record(worker)
        vm_state = states.get(worker.name)
        live = False
        if vm_state == 'running' and data['state'] == 'ready':
            try:
                verified_pane(rows, worker, data)
                live = True
            except Error:
                pass
        result.append({**data, 'worker': worker.name, 'vm': vm_state, 'livePane': live})
    return result


def check_capacity(root, free_gib=12):
    used = sum(1 for pattern in ('pw-*/workers/*/record.json', 'gh-*/record.json')
               for file in root.glob(pattern) if json.loads(file.read_text())['state'] != 'removed')
    require(used < LIMIT, 'The launcher already holds two guests. Remove a reviewed guest before another start.')
    require(os.access('/dev/kvm', os.R_OK | os.W_OK), 'This user needs access to /dev/kvm.')
    require(shutil.disk_usage(root).free >= free_gib * 1024**3, f'A new guest requires at least {free_gib} GiB of free host space.')


def start(root, run, worker, brief):
    check_capacity(root)
    require(not worker.exists(), 'This worker name already exists. Do not replay a start.')
    require(len(brief.encode()) <= 4096 and brief.strip() and all(c.isprintable() or c == '\n' for c in brief),
            'Supply a non-empty synthetic brief of at most 4096 bytes.')
    others = any(json.loads(p.read_text())['state'] == 'ready' for p in records(run))
    require((run.name in sessions()) == others, 'Unexpected Zellij session state. Check the existing workers first.')
    if others:
        require(not clients(run), 'Detach from this rehearsal before another start.')
        rows = panes(run)
        for file in records(run):
            data = record(file.parent)
            if data['state'] == 'ready':
                verified_pane(rows, file.parent, data)
    sock = run / 'v/.cache/smolvm/vms/0000000000000000/port-forward.sock'
    require(len(os.fsencode(sock)) <= 107, 'The Unix socket path is too long. Use a shorter private --state path.')
    worker.mkdir(mode=0o700)
    save(worker / 'record.json', {'state': 'reserved'})
    (worker / 'brief.md').write_text(brief + '\n')
    name = worker.name
    image = os.environ['PI_WORKER_IMAGE']
    vm(run, 'create', '--name', name, '--image', image, '--cpus', '2', '--mem', '1536',
       '--storage', '5', '--overlay', '1', '--stop-on-exit', timeout=120)
    vm(run, 'start', '--name', name, timeout=150)
    vm(run, 'cp', '--uid', '1000', '--gid', '1000', '--mode', '0600', str(worker / 'brief.md'), f'{name}:/workspace/brief.md')
    preflight = 'test "$(id -u)" = 1000 && test "$PWD" = /workspace && test -w . && test -x /bin/bash && test -x /bin/pi && test ! -S /nix/var/nix/daemon-socket/socket && test -z "${DISPLAY-}${WAYLAND_DISPLAY-}${SSH_AUTH_SOCK-}"'
    vm(run, 'exec', '--name', name, '--timeout', '5s', '--', '/bin/sh', '-ec', preflight)
    args = [*vm_command(run), 'exec', '--name', name, '-it', '--', '/bin/pi', '--offline', '--no-extensions',
            '--no-mcp', '--no-approve', '--no-skills', '--no-context-files', '--tools', 'read,bash,edit,write',
            '--session-id', run.name + '-' + name, '--name', 'offline-' + name,
            '--model', 'local-fixture/fixture', '--', '@/workspace/brief.md', INITIAL]
    console = worker / 'console'
    env = [f'{k}={v}' for k, v in guest_env(run).items()]
    console.write_text('#!/bin/sh\ncd ' + shlex.quote(str(run)) + ' || exit 1\nexec ' +
                       shlex.join(['/run/current-system/sw/bin/env', '-i', *env, *args]) + '\n')
    console.chmod(0o700)
    if others:
        with tab_client(run):
            zellij('--session', run.name, 'action', 'new-tab', '--no-focus', '--close-on-exit', '--name', name,
                   '--cwd', str(worker), '--', str(console), cwd=worker)
            pane = wait_pane(run, worker)
    else:
        zellij('--config', str(run / 'config.kdl'), 'attach', '-b', '--close-on-exit', run.name, '--', str(console), cwd=worker)
        pane = wait_pane(run, worker)
    zellij('--session', run.name, 'action', 'rename-tab', '--tab-id', str(pane['tab_id']), name)
    save(worker / 'record.json', {'state': 'ready', 'tab': pane['tab_id'], 'pane': pane['id']})
    return {'mode': 'offline-fixture', 'run': run.name, 'worker': name, 'pane': pane['id'], 'tab': name}


def wait_pane(run, worker):
    end = time.monotonic() + 45
    while time.monotonic() < end:
        try:
            pane = find_pane(panes(run), worker)
            screen = zellij('--session', run.name, 'action', 'dump-screen', '--pane-id', f'terminal_{pane["id"]}').stdout
            if b'Offline receipt 1:' in screen and f' - offline-{worker.name} - ' in pane['title']:
                vm(run, 'exec', '--name', worker.name, '--timeout', '3s', '--', '/bin/test', '-s', '/workspace/result.md')
                return pane
        except Error as exc:
            last = str(exc)
        else:
            last = 'The expected title, receipt or result file was absent.'
        time.sleep(0.4)
    raise Error(f'No offline reply in the new pane: {last} State retained: {worker}')


def send(run, worker, text):
    require(0 < len(text) <= 512 and text.isascii() and text.isprintable() and text[0].isalnum(),
            'Use a single synthetic text line that starts with a letter or digit, at most 512 ASCII characters.')
    pane = running_pane(run, worker)
    require(not clients(run), 'Detach all clients before scripted input.')
    target = ['--pane-id', f'terminal_{pane["id"]}']
    zellij('--session', run.name, 'action', 'paste', *target, '--', text)
    zellij('--session', run.name, 'action', 'send-keys', *target, 'Enter')
    return {'dispatched': worker.name, 'receiptHash': hashlib.sha256(text.encode()).hexdigest()[:10]}


def collect(run, worker):
    state = machines(run).get(worker.name)
    require(state in ('running', 'stopped'), 'No guest disk is available for collection.')
    if state == 'stopped':
        vm(run, 'start', '--name', worker.name, timeout=150)
    try:
        extract = f'test -f result.md && test ! -L result.md && head -c {RESULT_LIMIT + 1} result.md'
        output = vm(run, 'exec', '--name', worker.name, '--timeout', '5s', '--', '/bin/sh', '-ec', extract).stdout
        require(0 < len(output) <= RESULT_LIMIT and b'\0' not in output, 'Expected a text result of 1 to 65536 bytes.')
        output.decode('utf-8')
        digest = hashlib.sha256(output).hexdigest()
        path = run / 'results' / f'{worker.name}-{digest}.md'
        if path.exists():
            require(not path.is_symlink() and path.read_bytes() == output, 'The previous result differs.')
        else:
            with path.open('xb') as f:
                f.write(output)
        return {'file': str(path), 'sha256': digest}
    finally:
        if state == 'stopped':
            vm(run, 'stop', '--name', worker.name, timeout=45)


def stop(run, worker):
    data = record(worker)
    require(data['state'] != 'removed', 'This worker was removed.')
    state = machines(run).get(worker.name)
    require(state in (None, 'running', 'unreachable', 'stopped'), 'Unknown guest state. No change made.')
    if state in ('running', 'unreachable'):
        vm(run, 'stop', '--name', worker.name, timeout=45)
    save(worker / 'record.json', {**data, 'state': 'stopped'})


def remove(run, worker, reviewed):
    state = record(worker)['state']
    require(state in ('stopped', 'removed'), 'Stop this worker before removal.')
    actual = machines(run).get(worker.name)
    require(actual is None or (state == 'stopped' and actual == 'stopped'), 'Unexpected guest state. No guest was removed.')
    if reviewed is not None and state != 'removed':
        require(re.fullmatch('[a-f0-9]{64}', reviewed), 'Provide the SHA-256 digest of the reviewed result.')
        path = run / 'results' / f'{worker.name}-{reviewed}.md'
        require(path.is_file() and not path.is_symlink(), 'Collect and review the result before removal.')
        require(collect(run, worker)['sha256'] == reviewed, 'The guest result changed. Review it before removal.')
    if actual is not None:
        require(machines(run).get(worker.name) == 'stopped', 'The guest must remain stopped before removal.')
        vm(run, 'delete', '--name', worker.name, '--force', timeout=45)
    save(worker / 'record.json', {'state': 'removed'})
    if all(json.loads(f.read_text())['state'] == 'removed' for f in records(run)):
        require(not machines(run), 'Unexpected guests remain. The runtime files were kept.')
        if run.name in sessions():
            require(not clients(run) and all(p['is_plugin'] for p in panes(run)),
                    'A client or terminal remains. The Zellij session was kept.')
            zellij('kill-session', run.name)
        for name in ('v', 'local'):
            path = run / name
            if path.exists():
                shutil.rmtree(private(path) if name == 'local' else path)


def cli():
    parser = argparse.ArgumentParser(prog='pi-worker', description=__doc__,
                                     epilog='For the offline dummy form, use scripts/pi-worker handover --help.')
    parser.add_argument('--state', type=Path, default=Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state')) / 'pi-workers')
    subs = parser.add_subparsers(dest='action', required=True)
    subs.add_parser('new', help='reserve a unique run identifier')
    ls = subs.add_parser('list', help='show worker records and live guest and pane status')
    ls.add_argument('run', nargs='?')
    for action in ('start', 'attach', 'send', 'collect', 'stop', 'remove'):
        sub = subs.add_parser(action)
        sub.add_argument('run')
        sub.add_argument('worker')
        if action == 'start':
            sub.add_argument('--fixture', action='store_true', required=True, help='use the offline receipt responder')
            sub.add_argument('--brief', required=True, help='synthetic text only')
        if action == 'send':
            sub.add_argument('text', help='one line for the existing Pi conversation')
        if action == 'remove':
            choice = sub.add_mutually_exclusive_group(required=True)
            choice.add_argument('--reviewed', metavar='SHA256', help='digest of the collected and reviewed result')
            choice.add_argument('--discard', action='store_true', help='discard this stopped test guest without a result')
    a = parser.parse_args()
    os.umask(0o077)
    root = private(a.state.expanduser().absolute(), True)
    if a.action == 'new':
        run = root / ('pw-' + secrets.token_hex(6))
        run.mkdir(mode=0o700)
        private(run / 'workers', True)
        private(run / 'results', True)
        shutil.copyfile(os.environ['PI_WORKER_ZELLIJ_CONFIG'], run / 'config.kdl')
        return run.name
    if a.action == 'list' and not a.run:
        return sorted(d.name for d in root.iterdir() if re.fullmatch(RUN, d.name) and d.is_dir())
    run = private(root / identifier(RUN, a.run))
    with (root / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if a.action == 'list':
            return status(run)
        worker = run / 'workers' / identifier(NAME, a.worker)
        if a.action == 'start':
            return start(root, run, worker, a.brief)
        record(worker)
        if a.action in ('collect', 'stop', 'remove') and run.name in sessions():
            require(not clients(run), 'Detach all clients before collection or shutdown.')
        if a.action == 'collect':
            return collect(run, worker)
        if a.action == 'send':
            return send(run, worker, a.text)
        if a.action == 'stop':
            stop(run, worker)
        if a.action == 'remove':
            remove(run, worker, a.reviewed)
        if a.action == 'attach':
            pane = running_pane(run, worker)
            require(not os.environ.get('ZELLIJ') and sys.stdin.isatty(), 'Attach from a separate terminal outside Zellij. Use send for a scripted correction.')
            print(f'Select tab {worker.name} with Alt+{pane["tab_position"] + 1} before you type. Alt+d detaches.', file=sys.stderr, flush=True)
            lock.close()
            os.execvpe('zellij', ['zellij', '--config', str(run / 'config.kdl'), 'attach', run.name], zellij_env())
        return {'worker': worker.name, 'state': record(worker)['state']}


if __name__ == '__main__':
    try:
        value = cli()
        print(value if isinstance(value, str) else json.dumps(value))
    except (Error, OSError, ValueError, KeyError, subprocess.TimeoutExpired) as exc:
        sys.exit(f'pi-worker: {exc}')
