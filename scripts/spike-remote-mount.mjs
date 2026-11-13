import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRemoteMounts } from '../packages/kernel-host/remote-mount.js';
import { FsServer } from '../packages/kernel-host/fs-server.js';
import { createKernelFs } from '../packages/kernel-host/kernel-fs.js';
import * as P from '../packages/protocol/syscall.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vivari-remote-'));
const disk = p => path.join(root, p);
const stat = s => JSON.stringify({ kind: s.isDirectory() ? 'dir' : s.isSymbolicLink() ? 'symlink' : 'file', size: s.size, mode: s.mode & 0o7777, ino: s.ino });
const vfs = {
  exists: p => fs.existsSync(disk(p)), mkdir: (p, recursive) => fs.mkdirSync(disk(p), { recursive }),
  lstat: p => stat(fs.lstatSync(disk(p))), stat: p => stat(fs.statSync(disk(p))),
  readdir: p => fs.readdirSync(disk(p)), symlink: (target, p) => fs.symlinkSync(target, disk(p)), readlink: p => fs.readlinkSync(disk(p)),
  read_file: p => new Uint8Array(fs.readFileSync(disk(p))), write_file: (p, b) => fs.writeFileSync(disk(p), b),
  open: (p, flags, mode) => fs.openSync(disk(p), flags, mode), close: fd => fs.closeSync(fd),
  fstat: fd => stat(fs.fstatSync(fd)), fd_read: (fd, size, at) => { const b = Buffer.alloc(size); return b.subarray(0, fs.readSync(fd, b, 0, size, at < 0 ? null : at)); },
};
const hash = b => createHash('sha256').update(b).digest('hex');
const objects = new Map(), cacheBytes = new Map(), deletedCache = [];
const cache = { async get(k) { return cacheBytes.get(k); }, async put(k, v) { cacheBytes.set(k, v.slice()); }, async delete(k) { deletedCache.push(k); cacheBytes.delete(k); } };
let requested = [], gate, onGatedRequest;
const remote = createRemoteMounts(vfs, { cache, fetcher: async (url, options) => {
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
  const h = new URL(url).pathname.split('/').pop(); requested.push(h);
  if (gate) { onGatedRequest?.(); await gate; }
  if (!objects.has(h)) throw Error('offline');
  return new Response(objects.get(h));
} });
const file = (name, text) => { const bytes = Buffer.from(text), sha256 = hash(bytes); objects.set(sha256, bytes); return { path: name, kind: 'file', size: bytes.length, mode: 0o644, sha256 }; };
const index = file('index.js', 'module.exports="version one";');
const cold = file('optional.wasm', 'large synthetic optional content');
const nested = file('data/nested.js', 'nested content');
const manifest = { version: 1, imageId: 'a'.repeat(64), entries: [index, cold, nested,
  { path: 'data', kind: 'dir', mode: 0o755 },
  { path: 'alias.js', kind: 'symlink', mode: 0o777, target: './index.js' }] };
const server = new FsServer(vfs); server.remote = remote;
const clients = new Map();
for (const id of [1, 2, 3]) { const sab = new SharedArrayBuffer(P.SAB_BYTES); server.register(id, sab); clients.set(id, P.makeViews(sab)); }
const s = P.encodeString, u = P.u32ToBytes;
function begin(id, op, fields) {
  const { ctrl, data } = clients.get(id), req = P.encodeRequest(fields);
  data.set(req); Atomics.store(ctrl, P.I_OPCODE, op); Atomics.store(ctrl, P.I_REQ_LEN, req.length); Atomics.store(ctrl, P.I_STATE, P.STATE_REQUEST);
  const done = server.service(id);
  const result = () => ({ state: Atomics.load(ctrl, P.I_STATE), bytes: data.slice(0, Atomics.load(ctrl, P.I_RES_LEN)) });
  return { immediate: result(), done: Promise.resolve(done).then(result) };
}
const request = (id, op, fields) => begin(id, op, fields).done;
const text = result => P.decodeBytes(result.bytes);
try {
  const messages = [];
  const bridge = createKernelFs({ postMessage: message => messages.push(message) });
  const rejected = bridge.fs.mountRemote({}, {});
  const message = messages.at(-1);
  bridge.onMessage({ type: 'fs-remote-mount-err', id: message.id, error: 'EINVAL', code: 'EINVAL' });
  await assert.rejects(rejected, { code: 'EINVAL' });
  const mounted = remote.mount(manifest, { mountPoint: '/runtimes/one', baseUrl: 'https://cdn.invalid/runtime/' });
  assert.equal(mounted.files, 3, 'file count excludes directories and symlinks');
  assert.equal(requested.length, 0);
  assert.equal(JSON.parse(text(await request(1, P.OP_STAT, [s('/runtimes/one/index.js')]))).size, index.size);
  assert.match(text(await request(1, P.OP_READDIR, [s('/runtimes/one')])), /optional.wasm/);
  assert.equal(JSON.parse(text(await request(1, P.OP_STAT, [s('/runtimes/one/data')]))).kind, 'dir');
  assert.equal(JSON.parse(text(await request(1, P.OP_STAT, [s('/runtimes/one/data/nested.js')]))).size, nested.size);
  assert.match(text(await request(1, P.OP_READ_FILE, [s('/runtimes/one/data')])), /^EISDIR(?::|$)/);
  assert.equal(text(await request(1, P.OP_READ_FILE, [s('/runtimes/one/index.js/../optional.wasm')])), 'ENOTDIR');
  assert.equal(requested.length, 0, 'metadata must not fetch bodies');
  const opened = await request(1, P.OP_OPEN, [s('/runtimes/one/alias.js'), u(0), u(0)]);
  const fd = P.bytesToU32(opened.bytes);
  assert.equal(requested.length, 0, 'opening a file is not reading it');
  assert.equal(JSON.parse(text(await request(1, P.OP_FSTAT, [u(fd)]))).size, index.size);
  let release; gate = new Promise(resolve => { release = resolve; });
  const read = begin(1, P.OP_FD_READ, [u(fd), u(index.size), P.f64ToBytes(0)]);
  assert.equal(read.immediate.state, P.STATE_REQUEST);
  assert.equal((await request(2, P.OP_EXISTS, [s('/runtimes/one/optional.wasm')])).bytes[0], 1, 'another client remains serviceable');
  const alsoRead = begin(2, P.OP_READ_FILE, [s('/runtimes/one/index.js')]);
  release(); gate = null;
  assert.match(text(await read.done), /version one/);
  assert.match(text(await alsoRead.done), /version one/);
  assert.equal(JSON.parse(text(await request(1, P.OP_STAT, [s('/runtimes/one/index.js')]))).mtimeMs, 0, 'hydration does not change immutable metadata');
  assert.equal(requested.length, 1, 'concurrent readers share the request');
  await request(1, P.OP_CLOSE, [u(fd)]);
  assert.equal(remote.stats().loadedFiles, 1);
  assert.equal(fs.statSync(disk('/runtimes/one/optional.wasm')).size, 0, 'unread payload is only metadata');

  fs.mkdirSync(disk('/links'));
  vfs.symlink('../runtimes/one', '/links/current');
  for (const p of ['/runtimes/one/index.js', '/links/current/index.js', '/links/current/../one/index.js']) {
    assert.equal(text(await request(1, P.OP_WRITE_FILE, [s(p), s('tamper')])), 'EROFS');
  }
  const aliasOpen = await request(1, P.OP_OPEN, [s('/links/current/index.js'), u(0), u(0)]);
  const aliasFd = P.bytesToU32(aliasOpen.bytes);
  fs.unlinkSync(disk('/links/current')); vfs.symlink('../elsewhere', '/links/current');
  assert.equal(text(await request(1, P.OP_FD_WRITE, [u(aliasFd), P.f64ToBytes(0), s('bad')])), 'EROFS', 'an fd keeps its immutable identity after an alias changes');
  await request(1, P.OP_CLOSE, [u(aliasFd)]);
  fs.unlinkSync(disk('/links/current')); vfs.symlink('../runtimes/one', '/links/current');
  assert.equal(text(await request(1, P.OP_RENAME, [s('/runtimes'), s('/moved')])), 'EROFS');
  assert.equal(text(await request(1, P.OP_LINK, [s('/links/current/index.js'), s('/copied')])), 'EROFS');
  assert.throws(() => server.writeLarge('/links/current/index.js', Buffer.from('bad')), { code: 'EROFS' });
  assert.throws(() => server.writeBatch([{ path: '/links/current/index.js' }], new ArrayBuffer(0)), { code: 'EROFS' });

  const versionTwo = file('index.js', 'module.exports="version two";');
  const second = { ...manifest, imageId: 'b'.repeat(64), entries: [versionTwo, { ...index, path: 'shared.js' }, cold] };
  remote.mount(second, { mountPoint: '/runtimes/two', baseUrl: 'https://another.invalid/' });
  objects.delete(index.sha256);
  assert.match(text(await request(1, P.OP_READ_FILE, [s('/runtimes/two/shared.js')])), /version one/);
  assert.equal(requested.length, 1, 'content cache is shared across versioned roots');
  assert.equal(remote.stats().cacheHits, 1);
  assert.match(text(await request(1, P.OP_READ_FILE, [s('/runtimes/two/index.js')])), /version two/);
  assert.equal(text(await request(1, P.OP_READ_FILE, [s('/runtimes/one/index.js')])), 'module.exports="version one";');
  for (const version of ['one', 'two']) {
    vfs.mkdir('/homes/' + version, true);
    const written = await request(1, P.OP_WRITE_FILE, [s('/homes/' + version + '/settings.json'), s(JSON.stringify({ version }))]);
    assert.equal(written.state, P.STATE_RESPONSE_OK);
  }
  assert.equal(JSON.parse(text(await request(1, P.OP_READ_FILE, [s('/homes/one/settings.json')]))).version, 'one');
  assert.equal(JSON.parse(text(await request(1, P.OP_READ_FILE, [s('/homes/two/settings.json')]))).version, 'two');
  objects.delete(cold.sha256);
  assert.equal(text(await request(1, P.OP_READ_FILE, [s('/runtimes/one/optional.wasm')])), 'EIO', 'offline miss never returns empty success');
  objects.set(cold.sha256, Buffer.alloc(cold.size, 1));
  assert.equal(text(await request(1, P.OP_READ_FILE, [s('/runtimes/one/optional.wasm')])), 'EIO', 'invalid digest is rejected');
  assert.equal(remote.stats().loadedFiles, 3);
  cacheBytes.set(cold.sha256, new Uint8Array(cold.size));
  objects.set(cold.sha256, Buffer.from('large synthetic optional content'));
  assert.equal(text(await request(1, P.OP_READ_FILE, [s('/runtimes/one/optional.wasm')])), 'large synthetic optional content', 'corrupt persistent cache is discarded and replaced with verified bytes');
  assert.ok(deletedCache.includes(cold.sha256), 'corrupt cache entries are explicitly evicted');
  assert.throws(() => remote.mount({ ...manifest, entries: [{ ...index, path: '../escape' }] }, { mountPoint: '/bad', baseUrl: 'https://cdn.invalid/' }), { code: 'EINVAL' });
  assert.equal(vfs.exists('/bad'), false);
  const left = file('left.js', 'left'), right = file('right.js', 'right');
  const packedBytes = Buffer.from('leftright'), packHash = hash(packedBytes);
  objects.set(packHash, packedBytes);
  const packed = (entry, offset) => ({ ...entry, pack: { sha256: packHash, size: packedBytes.length, offset } });
  const packedManifest = { ...manifest, entries: [packed(left, 0), packed(right, 4), { ...cold, path: 'unread.wasm' }] };
  remote.mount(packedManifest, { mountPoint: '/packed', baseUrl: 'https://cdn.invalid/' });
  const before = requested.length;
  assert.equal(fs.statSync(disk('/packed/left.js')).size, 0);
  let releasePack; gate = new Promise(resolve => { releasePack = resolve; });
  const firstPackRead = begin(1, P.OP_READ_FILE, [s('/packed/left.js')]);
  const secondPackRead = begin(2, P.OP_READ_FILE, [s('/packed/right.js')]);
  releasePack(); gate = null;
  assert.equal(text(await firstPackRead.done), 'left');
  assert.equal(text(await secondPackRead.done), 'right');
  assert.equal(requested.length - before, 1, 'different slices coalesce into one pack fetch');
  assert.equal(fs.statSync(disk('/packed/unread.wasm')).size, 0);
  assert.throws(() => remote.mount({ ...manifest, entries: [packed(right, 6)] }, { mountPoint: '/invalid-pack', baseUrl: 'https://cdn.invalid/' }), { code: 'EINVAL' });
  remote.mount({ ...manifest, entries: [{ ...packed(left, 0), sha256: right.sha256 }] }, { mountPoint: '/bad-slice', baseUrl: 'https://cdn.invalid/' });
  assert.equal(text(await request(1, P.OP_READ_FILE, [s('/bad-slice/left.js')])), 'EIO', 'a valid pack cannot authorize an incorrect file digest');
  const broken = { ...packed(left, 0), pack: { sha256: 'c'.repeat(64), size: 9, offset: 0 } };
  objects.set(broken.pack.sha256, packedBytes);
  remote.mount({ ...manifest, entries: [broken] }, { mountPoint: '/bad-pack', baseUrl: 'https://cdn.invalid/' });
  assert.equal(text(await request(1, P.OP_READ_FILE, [s('/bad-pack/left.js')])), 'EIO', 'pack integrity failure never yields placeholder bytes');
  for (let i = 0; i < 10; i++) {
    const bytes = Buffer.alloc(1024 * 1024, i), sha256 = hash(bytes);
    objects.set(sha256, bytes);
    const part = bytes.subarray(0, 16);
    const entry = { path: 'part.js', kind: 'file', size: part.length, mode: 0o644, sha256: hash(part), pack: { sha256, size: bytes.length, offset: 0 } };
    remote.mount({ ...manifest, entries: [entry] }, { mountPoint: '/lru/' + i, baseUrl: 'https://cdn.invalid/' });
    assert.equal((await request(1, P.OP_READ_FILE, [s('/lru/' + i + '/part.js')])).state, P.STATE_RESPONSE_OK);
    assert.ok(remote.stats().residentPackBytes <= 8 * 1024 * 1024, 'pack RAM has a fixed budget');
  }
  const slow = file('slow.js', 'late client content');
  remote.mount({ ...manifest, entries: [slow] }, { mountPoint: '/late', baseUrl: 'https://cdn.invalid/' });
  let releaseLate;
  gate = new Promise(resolve => { releaseLate = resolve; });
  const reachedFetch = new Promise(resolve => { onGatedRequest = resolve; });
  const lateRead = begin(3, P.OP_READ_FILE, [s('/late/slow.js')]);
  await reachedFetch;
  server.unregister(3);
  const replacementSab = new SharedArrayBuffer(P.SAB_BYTES);
  server.register(3, replacementSab);
  const replacement = P.makeViews(replacementSab); clients.set(3, replacement);
  assert.equal((await request(3, P.OP_EXISTS, [s('/late/slow.js')])).state, P.STATE_RESPONSE_OK);
  Atomics.store(replacement.ctrl, P.I_STATE, P.STATE_IDLE);
  releaseLate(); gate = null; onGatedRequest = undefined;
  await lateRead.done;
  assert.equal(Atomics.load(replacement.ctrl, P.I_STATE), P.STATE_IDLE, 'a late hydration reply cannot answer a reused client identity');
  const uncached = file('index.js', 'cache unavailable content');
  const unavailableCache = createRemoteMounts(vfs, {
    cache: { async get() { throw Error('cache read unavailable'); }, async put() { throw Error('cache write unavailable'); } },
    fetcher: async () => new Response(objects.get(uncached.sha256)),
  });
  unavailableCache.mount({ ...manifest, entries: [uncached] }, { mountPoint: '/cache-unavailable', baseUrl: 'https://cdn.invalid/' });
  await unavailableCache.ensure('/cache-unavailable/index.js');
  assert.equal(P.decodeBytes(vfs.read_file('/cache-unavailable/index.js')), 'cache unavailable content');
  assert.equal(unavailableCache.stats().cacheWriteErrors, 1);
  assert.equal(unavailableCache.ensure('/cache-unavailable/index.js'), undefined, 'materialized RAM remains usable without persistent cache');
  console.log('PASS: metadata-only mount, descriptor hydration, nonblocking/deduplicated reads, immutable aliases, integrity, offline errors and multi-version cache sharing');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
