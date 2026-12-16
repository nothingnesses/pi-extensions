"""Test the dummy handover with a guest-only RFB client. Do not open the host desktop."""

import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import time

from handover.desktop import PARKED, PASS, SOCKET, connections, display_connection, nu_arg


def key(sock, symbol):
    for down in (1, 0):
        sock.sendall(struct.pack('>BBHI', 4, down, 0, symbol))
    time.sleep(.06)


def check(command, state, info, *, reload_page):
    run = info['run']
    folder = state / run
    path = folder / SOCKET
    assert info['state'] == 'handed-over' and info['guest'] == 'form-demo'
    assert info['viewerCommand'].endswith(f' -SendClipboard=0 -AcceptClipboard=0 {nu_arg(path)}')
    assert info['finishCommand'].endswith(f' --state {nu_arg(state)} finish {run} --returned')
    assert path.stat().st_mode & 0o777 == 0o600 and folder.stat().st_mode & 0o777 == 0o700
    assert command('show', run, '--json') == info
    command('finish', run, error='--returned')
    command('discard', run, error='--returned')
    with display_connection(path) as viewer:
        command('finish', run, '--returned', error='A viewer is still connected')
        command('discard', run, '--returned', error='A viewer is still connected')
        assert command('show', run, '--json') == info
        if reload_page:
            key(viewer, 0xffc2)  # X11 F5.
        else:
            key(viewer, 0xff09)  # Tab from Worker field to Your word.
            for letter in 'kiwi':
                key(viewer, ord(letter))
        time.sleep(.4)
    # The SmolVM relay can retain its accepted socket briefly after the viewer exits.
    for _ in range(200):
        if all(flags == '00010000' and state == '01' for flags, state in connections(path)):
            break
        time.sleep(.1)
    else:
        raise AssertionError('The test viewer connection did not close.')
    if reload_page:
        command('finish', run, '--returned', error='reloaded or replaced')
        assert not path.exists() and (folder / PARKED).is_socket()
        command('show', run, '--json', error='no open handover')
        final = command('discard', run, '--returned')
        assert final['outcome'] == 'discarded' and 'receipt' not in final
    else:
        final = command('finish', run, '--returned')
        assert final['outcome'] == 'passed' and final['receipt'] == PASS
    assert final['state'] == 'removed'
    assert sorted(p.name for p in folder.iterdir()) == ['record.json']
    record = folder / 'record.json'
    assert record.stat().st_mode & 0o777 == 0o600
    assert {'run': run, **json.loads(record.read_text())} == final and 'kiwi' not in record.read_text()
    command('finish', run, '--returned', error='already removed')
    return final


def client(prefix):
    def call(*args, error=None):
        result = subprocess.run([*prefix, *args], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=450)
        if error:
            assert result.returncode and error in result.stderr, (args, result.returncode, result.stderr[-1200:])
            return None
        assert result.returncode == 0, (args, result.returncode, result.stderr[-1200:])
        return json.loads(result.stdout)
    return call


def main(launcher):
    os.umask(0o077)
    box = Path(tempfile.mkdtemp(prefix='gh-r-', dir='/tmp'))
    state = box / 'test state'
    command = client([launcher, '--state', str(state)])
    print(f'Private dummy test state: {box}', flush=True)
    results = []
    try:
        for reload_page in (False, True):
            info = command('start', '--json')
            result = check(command, state, info, reload_page=reload_page)
            results.append(result)
            print(f'{result["run"]}: {result["outcome"]}', flush=True)
        assert all(row['state'] == 'removed' for row in command('list'))
        (box / 'report.json').write_text(json.dumps(results, indent=2) + '\n')
    finally:
        for row in command('list'):
            if row['state'] != 'removed':
                command('discard', row['run'], '--returned')
    print(f'No guest remains. Report: {box}/report.json')
