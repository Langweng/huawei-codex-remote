import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readProjectImage } from './images.mjs';

const png = Buffer.from('89504e470d0a1a0a', 'hex');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-img-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const root = join(dir, 'project');
  const cwd = join(root, 'runs');
  await mkdir(cwd, {recursive: true});
  return {root, cwd, read: src => readProjectImage(src, cwd, root)};
}

test('recognized raster signatures, MIME types and unchanged binary data', async t => {
  const {cwd, read} = await fixture(t);
  for (const [name, type, data] of [
    ['plot.PNG', 'image/png', png],
    ['a.jpg', 'image/jpeg', Buffer.from('ffd8ffe0', 'hex')],
    ['b.JPEG', 'image/jpeg', Buffer.from('ffd8ffe1', 'hex')],
    ['first.gif', 'image/gif', Buffer.from('GIF87a')],
    ['second.gif', 'image/gif', Buffer.from('GIF89a')],
    ...['VP8 ', 'VP8L', 'VP8X'].map((chunk, i) =>
      [i + '.webp', 'image/webp', Buffer.from('RIFF\x08\0\0\0WEBP' + chunk)]),
  ]) {
    await writeFile(join(cwd, name), data);
    assert.deepEqual(await read(name), {data, type});
  }
});

test('relative paths use thread cwd, absolute paths may point elsewhere in the project', async t => {
  const {cwd, root, read} = await fixture(t);
  const name = '结果 (1).png';
  const file = join(cwd, name);
  await writeFile(file, png);
  await writeFile(join(root, name), Buffer.concat([png, Buffer.from('other')]));
  for (const path of [name, './' + name, encodeURIComponent(name), file]) {
    assert.deepEqual((await read(path)).data, png);
  }
  assert.equal((await read(join(root, name))).data.length, png.length + 5);
  assert.equal(await readProjectImage(name, undefined, root), null);
  assert.equal(await readProjectImage(name, cwd, undefined), null);
});

test('blocks hidden paths, traversal, URI schemes and malformed input before normalization', async t => {
  const {cwd, read} = await fixture(t);
  await mkdir(join(cwd, '.secret'));
  await mkdir(join(cwd, 'https:'));
  await writeFile(join(cwd, 'valid.png'), png);
  await writeFile(join(cwd, '.hidden.png'), png);
  await writeFile(join(cwd, '.secret', 'valid.png'), png);
  await writeFile(join(cwd, 'https:', 'valid.png'), png);
  await writeFile(join(cwd, 'data:valid.png'), png);
  for (const path of [
    null, {}, '', 'invalid%XX.png', 'valid.png\0', '.hidden.png', '.secret/valid.png',
    '%2ehidden.png', '%2Esecret%2Fvalid.png', '../runs/valid.png', '%2e%2e/runs/valid.png',
    'https://valid.png', 'https%3a//valid.png', 'data:valid.png', 'file:///valid.png',
    '/' + join(cwd, 'valid.png'), 'missing.png',
  ]) {
    assert.equal(await read(path), null, String(path));
  }
});

test('symlinks may not escape the project or reveal hidden files', async t => {
  const {root, cwd, read} = await fixture(t);
  const other = root + '-sibling';
  await mkdir(other);
  await writeFile(join(other, 'out.png'), png);
  await writeFile(join(cwd, '.hidden.png'), png);
  await writeFile(join(cwd, 'good.png'), png);
  await symlink(join(other, 'out.png'), join(cwd, 'escape.png'));
  await symlink(other, join(cwd, 'folder'));
  await symlink('.hidden.png', join(cwd, 'hidden.png'));
  await symlink('good.png', join(cwd, 'alias.png'));
  for (const path of [join(other, 'out.png'), 'escape.png', 'folder/out.png', 'hidden.png']) {
    assert.equal(await read(path), null);
  }
  assert.deepEqual((await read('alias.png')).data, png);
});

test('only regular, nonempty, extension-matched images are returned', async t => {
  const {cwd, read} = await fixture(t);
  await mkdir(join(cwd, 'folder.png'));
  assert.equal(await read('folder.png'), null);
  for (const [name, body] of [
    ['empty.png', ''], ['mismatch.jpg', png], ['fake.png', '<html>'],
    ['vector.svg', '<svg/>'], ['text.txt', png], ['fake.gif', 'GIF88a'],
    ['fake.webp', 'RIFF1234WAVEVP8X'], ['broken.webp', 'RIFF1234WEBPzzzz'],
  ]) {
    await writeFile(join(cwd, name), body);
    assert.equal(await read(name), null, name);
  }
});

test('16 MiB is inclusive and larger files are refused', async t => {
  const {cwd, read} = await fixture(t);
  const path = join(cwd, 'large.png');
  const limit = 16 * 1024 * 1024;
  await writeFile(path, png);
  await truncate(path, limit);
  assert.equal((await read(path)).data.length, limit);
  await truncate(path, limit + 1);
  assert.equal(await read(path), null);
});
