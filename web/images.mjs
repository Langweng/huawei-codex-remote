import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';

const limit = 16 * 1024 * 1024;
const types = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'],
]);
const png = Buffer.from('89504e470d0a1a0a', 'hex');

function matches(data, type) {
  switch (type) {
    case 'image/png': return data.subarray(0, 8).equals(png);
    case 'image/jpeg': return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6));
    case 'image/webp':
      return data.toString('latin1', 0, 4) === 'RIFF' &&
        data.toString('latin1', 8, 12) === 'WEBP' &&
        ['VP8 ', 'VP8L', 'VP8X'].includes(data.toString('latin1', 12, 16));
    default: return false;
  }
}

function visibleChild(root, file) {
  const path = relative(root, file);
  return path !== '' && !isAbsolute(path) && path.split(sep).every(part => !part.startsWith('.'));
}

// The server supplies the trusted project root and the chosen thread's working directory.
export async function readProjectImage(src, cwd, root) {
  try {
    if (typeof src !== 'string' || !src || src.length > 16384 || !isAbsolute(root)) return null;
    const path = decodeURIComponent(src);
    if (/^[a-z][a-z0-9+.-]*:/i.test(path.trimStart()) || path.startsWith('//') ||
        /[\\\x00-\x1f\x7f]/.test(path) ||
        path.split('/').some(part => part !== '.' && part.startsWith('.'))) return null;
    if (!isAbsolute(path) && !isAbsolute(cwd)) return null;
    const candidate = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
    const type = types.get(extname(candidate).toLowerCase());
    if (!type || !visibleChild(root, candidate)) return null;

    const file = await realpath(candidate);
    if (!visibleChild(await realpath(root), file) || types.get(extname(file).toLowerCase()) !== type) return null;
    const before = await lstat(file);
    if (!before.isFile() || before.size < 1 || before.size > limit) return null;

    // Verify the opened file too, in case a path component changed after realpath.
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (process.platform === 'linux' && await readlink('/proc/self/fd/' + handle.fd) !== file) return null;
      const info = await handle.stat();
      if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size) return null;
      // A concurrent writer cannot make this read exceed the prechecked byte limit.
      const data = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < data.length) {
        const {bytesRead} = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) return null;
        offset += bytesRead;
      }
      if (!matches(data, type) || (await handle.stat()).size !== data.length) return null;
      return {data, type};
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}
