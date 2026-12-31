#!/usr/bin/env bash
# Run as the destination user. Key material is never passed as an argument.
set -euo pipefail
if [[ $# -ne 1 || ( $1 != add && $1 != remove && $1 != check ) ]]; then
  echo '用法  bash scripts/phone-key.sh add|check|remove' >&2
  exit 2
fi
umask 077
# Keep the caller's stdin on fd 3. Use isolated mode to ignore local Python modules.
exec python3 -I -X utf8 - "$1" 3<&0 <<'PY'
import base64
import fcntl
import hashlib
import os
import re
import secrets
import stat
import subprocess
import sys

action = sys.argv[1]
uid = os.getuid()
directory = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
keys = 'authorized_keys'
stdin = os.fdopen(3, 'rb')


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def prompt(message):
    print(message, flush=True)
    data = stdin.readline(8193)
    require(0 < len(data) <= 8192, '输入为空或过长，已取消。')
    return data.strip()


def get_key():
    line = prompt('粘贴手机导出的单行 ssh-ed25519 公钥并回车。请勿输入私钥或密码。')
    parts = line.split(None, 2)
    invalid = '无效的 Ed25519 公钥。请复制以 ssh-ed25519 开头的整行公钥。'
    require(len(parts) >= 2 and parts[0] == b'ssh-ed25519', invalid)
    blob = parts[1]
    require(re.fullmatch(rb'[A-Za-z0-9+/]{68}', blob), invalid)
    raw = base64.b64decode(blob, validate=True)
    require(raw.startswith(b'\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20'), invalid)
    public = b'ssh-ed25519 ' + blob
    result = subprocess.run(['ssh-keygen', '-E', 'sha256', '-lf', '-'],
                            input=public + b'\n', capture_output=True)
    require(result.returncode == 0 and result.stdout.startswith(b'256 SHA256:'), invalid)
    print('手机公钥指纹', result.stdout.split()[1].decode('ascii'))
    # Ignore any comment pasted with the key. Only a random local receipt identifies our line.
    return public, '.codex-phone-' + hashlib.sha256(raw).hexdigest()


def home_fd():
    path = os.environ.get('HOME', '')
    require(path.startswith('/') and '..' not in path.split('/'), '请检查当前用户的 HOME。')
    fd = os.open('/', directory)
    for name in path.split('/'):
        if name and name != '.':
            child = os.open(name, directory, dir_fd=fd)
            os.close(fd)
            fd = child
    st = os.fstat(fd)
    require(st.st_uid == uid and not st.st_mode & 0o022, '请检查家目录所有者和写权限。')
    return fd


def read_file(folder, name):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    except FileNotFoundError:
        return None, None
    with os.fdopen(fd, 'rb') as stream:
        st = os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == uid
                and stat.S_IMODE(st.st_mode) in (0o600, 0o644),
                '文件类型、所有者或权限异常，请检查 ~/.ssh 下的授权文件。')
        data = stream.read(8 * 1024 * 1024 + 1)
        require(len(data) <= 8 * 1024 * 1024, '授权文件过大，请联系管理员。')
        return data, (st.st_dev, st.st_ino, st.st_ctime_ns)


def replace(folder, name, previous, data):
    temp = '.phone-tmp-' + secrets.token_hex(16)
    fd = os.open(temp, os.O_CREAT | os.O_WRONLY | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=folder)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        require(read_file(folder, name) == previous, '授权文件已被其他程序更改，请重新检查。')
        if previous[0] is None:
            os.link(temp, name, src_dir_fd=folder, dst_dir_fd=folder, follow_symlinks=False)
        else:
            os.replace(temp, name, src_dir_fd=folder, dst_dir_fd=folder)
            temp = None
    finally:
        if temp:
            os.unlink(temp, dir_fd=folder)
    os.fsync(folder)


def confirm():
    word = action.upper() + '-' + str(secrets.randbelow(9000) + 1000)
    text = '授权该密钥以当前账号登录并执行命令' if action == 'add' else '撤销该手机公钥的新登录权限'
    answer = prompt(f'核对手机指纹后，输入 {word} 确认{text}。其他输入取消。')
    require(answer == word.encode('ascii'), '已取消。')


def run():
    require(uid == os.geteuid() and uid != 0 and not os.environ.get('SUDO_USER'),
            '请在目标普通用户的 SSH 会话中运行，不要使用 sudo。')
    public, receipt = get_key()
    parent = home_fd()
    # No filesystem changes while waiting for consent. Re-read under lock on confirmation.
    if action == 'add':
        confirm()
        try:
            os.mkdir('.ssh', 0o700, dir_fd=parent)
        except FileExistsError:
            pass
    try:
        folder = os.open('.ssh', directory, dir_fd=parent)
    except FileNotFoundError:
        raise SystemExit('当前用户没有 ~/.ssh 目录。')
    st = os.fstat(folder)
    require(st.st_uid == uid and stat.S_IMODE(st.st_mode) == 0o700,
            '请检查 ~/.ssh 属于当前用户且权限为 700。')
    if action == 'remove':
        confirm()
    # Serialize all invocations even across atomic replacement of authorized_keys.
    fcntl.flock(folder, fcntl.LOCK_EX)
    old = read_file(folder, keys)
    data = old[0] or b''
    record = read_file(folder, receipt)
    blob = public.split()[1]
    lines = data.split(b'\n')
    found = any(blob in line.split() for line in lines if not line.lstrip().startswith(b'#'))
    entry = record[0] or b''
    owned = (re.fullmatch(re.escape(public) + rb' codex-phone-[0-9a-f]{32}', entry)
             and lines.count(entry) == 1)
    if action == 'check':
        require(found, '在 authorized_keys 中未找到该公钥。')
        print('已找到本工具添加的公钥。' if owned else '公钥已存在，无法确认由本工具添加。')
    elif action == 'add':
        if found:
            print('公钥已经存在，原有条目及限制保持不变。')
            return
        require(record[0] is None, '已有撤销记录，但条目不匹配，请联系管理员。')
        entry = public + b' codex-phone-' + secrets.token_hex(16).encode('ascii')
        updated = data + (b'\n' if data and not data.endswith(b'\n') else b'') + entry + b'\n'
        require(len(updated) <= 8 * 1024 * 1024, '授权文件过大，请联系管理员。')
        replace(folder, receipt, record, entry)
        replace(folder, keys, old, updated)
        print('手机公钥已添加。请保留当前连接并从手机另开连接测试。')
    else:
        require(owned, '未找到唯一且完整匹配的本工具授权条目，未作更改。')
        lines.remove(entry)
        replace(folder, keys, old, b'\n'.join(lines))
        require(read_file(folder, receipt) == record, '撤销记录已变化，请手动核验。')
        os.unlink(receipt, dir_fd=folder)
        os.fsync(folder)
        print('已删除本工具添加的条目。已登录的连接不会断开。')
        if any(blob in line.split() for line in lines if not line.lstrip().startswith(b'#')):
            print('仍存在相同公钥的其他条目，请联系管理员核验。')


try:
    run()
except OSError as err:
    raise SystemExit(f'操作失败（{err.strerror}）。请检查 ssh-keygen、权限、符号链接和文件系统锁。')
PY
