"""Hand over a fixed, offline Chromium form in a disposable SmolVM guest."""

import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import stat
import struct
import subprocess
import sys
import time

from manager import Error, check_capacity, identifier, private, require, save, vm


RUN = r'gh-[0-9a-f]{10}'
GUEST = 'form-demo'
TITLE = 'Guest handover rehearsal'
SOCKET = 'viewer.sock'
PARKED = 'returned.sock'
PASS = {'samePage': True, 'workerUnchanged': True, 'hasWord': True}


def machines(run):
    if not (run / 'v').exists():
        return []
    rows = json.loads(vm(run, 'ls', '--json').stdout)
    require(isinstance(rows, list) and (not rows or len(rows) == 1 and rows[0]['name'] == GUEST),
            'Unexpected guests in this private run. No change made.')
    return rows


def running(run, previous_pid=None):
    rows = machines(run)
    require(rows and rows[0]['state'] == 'running', 'The guest stopped. Do not restart the form. Use discard after the viewer closes.')
    m = rows[0]
    require(m['network'] is False and m['ports'] == m['mounts'] == 0 and not m['credentials'] and not m['shared_folders']
            and not m['disks'] and not m['port_mappings'], 'Unexpected guest access. No page check made.')
    require(m['pid'] and (previous_pid is None or m['pid'] == previous_pid), 'The guest process changed. Do not resume this form.')
    return m['pid']


def phase(run, name, *args):
    return vm(run, 'exec', '--name', GUEST, '--timeout', '40s', '--', '/bin/node', '/bin/handover-phase.mjs', name, *args, timeout=50).stdout


def socket_id(path, *, restrict=False):
    info = path.lstat()
    require(stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid(), f'Expected an owned Unix socket: {path}')
    if restrict:
        path.chmod(0o600)
    require(stat.S_IMODE(path.lstat().st_mode) == 0o600, f'Expected a private viewer socket: {path}')
    return [info.st_dev, info.st_ino]


def connections(path):
    rows = (line.split(maxsplit=7) for line in Path('/proc/net/unix').read_text(errors='surrogateescape').splitlines()[1:])
    return [(row[3], row[5]) for row in rows if len(row) == 8 and row[7] == str(path)]


def require_idle(path, grace=0):
    deadline = time.monotonic() + grace
    while any(flags != '00010000' or state != '01' for flags, state in connections(path)):
        require(time.monotonic() < deadline, 'A viewer is still connected. Close only TigerVNC Viewer before you return control.')
        time.sleep(.1)


@contextmanager
def display_connection(path):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(5)
        sock.connect(str(path))

        def take(n):
            data = bytearray()
            while len(data) < n:
                chunk = sock.recv(n - len(data))
                require(chunk, 'The guest viewer disconnected during verification.')
                data.extend(chunk)
            return bytes(data)

        version = b'RFB 003.008\n'
        require(take(12) == version, 'Unexpected guest viewer protocol.')
        sock.sendall(version)
        require(1 in take(take(1)[0]), 'Unexpected guest viewer security types.')
        sock.sendall(b'\x01')
        require(take(4) == bytes(4), 'Guest viewer refused the private connection.')
        sock.sendall(b'\x01')
        width, height, length = struct.unpack('>HH16xI', take(24))
        name = b'SmolVM handover rehearsal'
        require((width, height, length) == (1024, 720, len(name)) and take(length) == name, 'Unexpected guest display.')
        yield sock


def nu_arg(value):
    text = str(value)
    if re.fullmatch(r'[/a-zA-Z0-9._+-]+', text):
        return text
    hashes = '#'
    while "'" + hashes in text:
        hashes += '#'
    return f"r{hashes}'{text}'{hashes}"


def handoff(run, data, as_json):
    require(data['state'] == 'handed-over', 'There is no open handover for this run.')
    path = run / SOCKET
    require(socket_id(path) == data['socket'] and ('00010000', '01') in connections(path), 'The verified viewer socket is no longer available.')
    viewer = Path(os.environ['PI_HANDOVER_VIEWER'])
    require(viewer.is_absolute() and os.access(viewer, os.X_OK), 'The pinned viewer executable is missing.')
    command = f'^{nu_arg(viewer)} -SendClipboard=0 -AcceptClipboard=0 {nu_arg(path)}'
    cli_path = Path(os.environ['PI_HANDOVER_CLI']).resolve(strict=True)
    finish = f'^{nu_arg(cli_path)} --state {nu_arg(run.parent)} finish {run.name} --returned'
    if as_json:
        return {'run': run.name, 'state': data['state'], 'guest': GUEST, 'title': TITLE, 'viewerCommand': command, 'finishCommand': finish}
    return (f'Run: {run.name}\nGuest: {GUEST}\nPage: {TITLE}\n'
            'At handover the worker field contained amber. Automation is paused.\n\n' + command + '\n\n'
            'Type a dummy word of 1 to 24 letters in Your word. Close only the viewer.\n'
            'Only after you return control, finish this run with:\n\n' + finish)


def start(root, as_json):
    check_capacity(root, free_gib=16)
    run = root / ('gh-' + secrets.token_hex(5))
    internal = run / 'v/.cache/smolvm/vms/0000000000000000/port-forward.sock'
    require(len(os.fsencode(internal)) <= 107, 'The Unix socket path is too long. Use a shorter private --state directory.')
    run.mkdir(mode=0o700)
    data = {'state': 'starting'}
    save(run / 'record.json', data)
    print(f'Preparing dummy run {run.name}.', file=sys.stderr, flush=True)
    try:
        path = run / SOCKET
        vm(run, 'create', '--name', GUEST, '--image', os.environ['PI_HANDOVER_IMAGE'], '--cpus', '2', '--mem', '2048',
           '--storage', '10', '--overlay', '1', '--stop-on-exit', '--expose-socket', f'/workspace/{SOCKET}:{path}', timeout=150)
        vm(run, 'start', '--name', GUEST, timeout=240)
        data['pid'] = running(run)
        data['socket'] = socket_id(path, restrict=True)
        prepared = json.loads(phase(run, 'prepare'))
        require(re.fullmatch('[0-9a-f-]{36}', prepared['visit']), 'Missing page identity.')
        data['visit'] = prepared['visit']
        phase(run, 'idle')
        with display_connection(path):
            pass
        data['state'] = 'handed-over'
        save(run / 'record.json', data)
        return handoff(run, data, as_json)
    except Exception:
        save(run / 'record.json', {**data, 'state': 'setup-failed'})
        print(f'No handover. Inspect run {run.name} before another start. Use discard to remove the dummy guest.', file=sys.stderr)
        raise


def take_back(run, data):
    path, parked = run / SOCKET, run / PARKED
    require_idle(path, grace=3)
    require_idle(parked)
    if os.path.lexists(path):
        key = socket_id(path, restrict=data['state'] in ('starting', 'setup-failed'))
        require(key == data.get('socket', key) and not os.path.lexists(parked), 'Unexpected viewer socket. No change made.')
        # Remove the published pathname before page access, so a late viewer cannot connect there.
        path.rename(parked)
        try:
            require_idle(path)
            require_idle(parked)
        except Error:
            parked.rename(path)
            raise
    elif os.path.lexists(parked):
        key = socket_id(parked)
        require(key == data.get('socket', key), 'Unexpected returned socket.')
    else:
        require(data['state'] != 'handed-over' or not any(m['state'] == 'running' for m in machines(run)),
                'The active viewer socket is missing.')


def cleanup(run, data):
    rows = machines(run)
    if rows:
        state = rows[0]['state']
        require(state in ('running', 'unreachable', 'stopped'), 'Unknown guest state. The run was kept.')
        if state != 'stopped':
            vm(run, 'stop', '--name', GUEST, timeout=45)
        rows = machines(run)
        require(rows and rows[0]['state'] == 'stopped', 'The test guest did not stop.')
        vm(run, 'delete', '--name', GUEST, '--force', timeout=45)
    require(not machines(run), 'Unexpected guests remain. The run was kept.')
    for name in (SOCKET, PARKED):
        path = run / name
        if os.path.lexists(path):
            require_idle(path)
            socket_id(path)
            path.unlink()
    for name in ('v', 'local'):
        path = run / name
        if path.exists():
            require(not path.is_symlink() and path.is_dir(), 'Unexpected engine state directory.')
            shutil.rmtree(path)
    result = {'state': 'removed', 'outcome': data['outcome']}
    if 'receipt' in data:
        result['receipt'] = data['receipt']
    save(run / 'record.json', result)
    return {'run': run.name, **result}


def cli():
    p = argparse.ArgumentParser(prog='pi-worker handover', description=__doc__)
    p.add_argument('--state', type=Path, default=Path(os.environ.get('XDG_STATE_HOME', Path.home() / '.local/state')) / 'pi-workers')
    subs = p.add_subparsers(dest='action', required=True)
    for key, help_text in (('start', 'start a new dummy form'), ('show', 'repeat the viewer command without a page check'),
                           ('list', 'list recorded runs without a page check'), ('finish', 'verify the returned form and remove the guest'),
                           ('discard', 'remove a disposable run without a page check')):
        sub = subs.add_parser(key, help=help_text)
        if key not in ('list', 'start'):
            sub.add_argument('run')
        if key in ('start', 'show'):
            sub.add_argument('--json', action='store_true', help='print the handover as JSON')
        if key in ('finish', 'discard'):
            sub.add_argument('--returned', required=True, action='store_true', help='confirm the viewer is closed and the operator returned control')
    a = p.parse_args()
    os.umask(0o077)
    root = a.state.expanduser().absolute()
    require(str(root).isprintable() and not any(c in str(root) for c in (':', '|', ';')), 'Use a printable state path without socket mapping separators.')
    private(root, True)
    with (root / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if a.action == 'list':
            return [{'run': f.parent.name, 'state': json.loads(f.read_text())['state']} for f in sorted(root.glob('gh-*/record.json'))]
        if a.action == 'start':
            return start(root, a.json)
        run = private(root / identifier(RUN, a.run))
        data = json.loads((run / 'record.json').read_text())
        if a.action == 'show':
            return handoff(run, data, a.json)
        require(data['state'] != 'removed', 'This run was already removed.')
        if a.action == 'finish':
            require(data['state'] in ('handed-over', 'returned', 'verified'), 'This run has no prepared form. Use discard.')
        take_back(run, data)
        if a.action == 'finish' and data['state'] != 'verified':
            data['state'] = 'returned'
            save(run / 'record.json', data)
            running(run, data['pid'])
            receipt = json.loads(phase(run, 'finish', data['visit']))
            require(receipt == PASS, 'No valid same-page receipt. The run was kept.')
            data.update(state='verified', outcome='passed', receipt=PASS)
        elif data['state'] != 'verified':
            data.update(state='discarding', outcome='discarded')
        save(run / 'record.json', data)
        return cleanup(run, data)


def main():
    try:
        value = cli()
        print(value if isinstance(value, str) else json.dumps(value))
    except (Error, OSError, ValueError, KeyError, subprocess.TimeoutExpired) as exc:
        sys.exit(f'pi-worker handover: {exc}')
