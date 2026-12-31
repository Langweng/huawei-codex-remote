#!/usr/bin/env bash
# Synthetic fixtures only. This never reads the operator's SSH configuration.
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "$0")/.." && pwd)
exec python3 -I -X utf8 - "$root/scripts/phone-key.sh" <<'PY'
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

if not os.getuid():
    raise SystemExit('Run as a non-root user.')
script = sys.argv[1]
with tempfile.TemporaryDirectory(prefix='phone-key-', dir='/tmp') as directory:
    home = Path(directory)
    env = {'PATH':'/usr/bin:/bin', 'HOME':str(home), 'LANG':'C.UTF-8'}
    def generate(name):
        subprocess.run(['ssh-keygen','-q','-t','ed25519','-N','','-f',str(home/name)],
                       stdin=subprocess.DEVNULL,check=True,env=env,cwd=home)
        return ' '.join((home/(name+'.pub')).read_text().split()[:2])
    phone = generate('phone')
    other = generate('other')
    folder = home/'.ssh'
    keys = folder/'authorized_keys'
    def start(action, key=phone):
        p = subprocess.Popen(['bash',script,action],env=env,cwd=home,text=True,
                              stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
        p.stdin.write(key+'\n')
        p.stdin.flush()
        return p
    def confirm(p, accept=True, ok=True):
        seen = ''
        for line in p.stdout:
            seen += line
            code = re.search(r'(ADD|REMOVE)-[0-9]{4}',line)
            if code:
                assert 'SHA256:' in seen
                p.stdin.write((code[0] if accept else 'cancel')+'\n')
                p.stdin.flush()
                break
        seen += p.communicate(timeout=10)[0]
        assert (p.returncode == 0) == ok, (seen,p.returncode)
    confirm(start('add','ssh-ed25519 malformed'),ok=False)
    confirm(start('add'),accept=False,ok=False)
    assert not folder.exists()
    # A linked .ssh or authorized_keys must never affect its target.
    dummy = home/'target'
    dummy.mkdir(mode=0o700)
    folder.symlink_to(dummy)
    confirm(start('add'),ok=False)
    assert not (dummy/'authorized_keys').exists()
    folder.unlink()
    folder.mkdir(mode=0o700)
    file = dummy/'safe'
    file.write_bytes(b'untouched')
    keys.symlink_to(file)
    confirm(start('add'),ok=False)
    keys.unlink()
    os.link(file,keys)
    confirm(start('add'),ok=False)
    assert file.read_bytes() == b'untouched'
    keys.unlink()
    restricted = ('command="echo allow",no-pty '+phone+' other-user-comment\n').encode()
    keys.write_bytes(restricted)
    confirm(start('add'))
    confirm(start('remove'),ok=False)
    assert keys.read_bytes() == restricted
    keys.unlink()
    folder.rmdir()
    confirm(start('add',phone+' fake ; echo comment'))
    assert (folder.stat().st_mode & 0o777) == 0o700
    assert (keys.stat().st_mode & 0o777) == 0o600
    assert b'fake' not in keys.read_bytes()
    confirm(start('check'))
    confirm(start('remove'))
    assert not keys.read_bytes()
    baseline = ('# sample\r\n'+other+' existing').encode()
    keys.write_bytes(baseline)
    confirm(start('add'))
    expected = keys.read_bytes()
    assert expected.startswith(baseline+b'\n'+phone.encode()+b' codex-phone-')
    confirm(start('remove',other),ok=False)
    confirm(start('remove'),accept=False,ok=False)
    assert keys.read_bytes() == expected
    keys.write_bytes(expected.replace(b'codex-phone-',b'changed-'))
    confirm(start('remove'),ok=False)
    assert b'changed-' in keys.read_bytes()
    keys.write_bytes(expected+restricted)
    confirm(start('remove'))
    assert keys.read_bytes() == baseline+b'\n'+restricted
    keys.write_bytes(baseline+b'\n')
    # Release several confirmations together to exercise concurrent adds.
    jobs=[start('add',k) for k in [phone]*5+[generate('third')]]
    for job in jobs:
        for line in job.stdout:
            match = re.search(r'ADD-[0-9]{4}',line)
            if match:
                job.stdin.write(match[0]+'\n')
                job.stdin.flush()
                break
    for job in jobs:
        out = job.communicate(timeout=10)[0]
        assert job.returncode == 0, out
    assert keys.read_bytes().count(phone.encode())==1
    assert keys.read_bytes().count(b'codex-phone-')==2
    confirm(start('remove'))
    assert keys.read_bytes().count(b'codex-phone-')==1
    assert keys.read_bytes().startswith(baseline+b'\n')
    print('PASS isolated phone key add/check/remove, permissions, duplicate, options, symlink, concurrency')
PY
