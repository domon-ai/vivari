import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createFsBinding } from '../packages/runtime/node/bindings/fs.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vivari-utf8-fd-'));
const calls = [];
const binding = createFsBinding({ process, sys: {
  open(p, flags, mode) { calls.push(['open', p]); return fs.openSync(p, flags, mode); },
  close(fd) { calls.push(['close', fd]); fs.closeSync(fd); },
  readFile(p) { return fs.readFileSync(p); },
  fstat(fd) { return fs.fstatSync(fd); },
  fdRead(fd, size, position) {
    const buffer = Buffer.alloc(Math.min(size, 7));
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, position < 0 ? null : position));
  },
  fdWrite(fd, bytes, position) {
    return fs.writeSync(fd, bytes, 0, Math.min(bytes.length, 5), position < 0 ? null : position);
  },
} });

try {
  const tmp = path.join(root, '.atomic.tmp');
  const target = path.join(root, 'workspace.json');
  const content = JSON.stringify({ value: '中文🌙', enabled: true });
  const fd = fs.openSync(tmp, 'wx', 0o600);
  binding.writeFileUtf8(fd, content, fs.constants.O_TRUNC | fs.constants.O_WRONLY, 0o666);
  assert.equal(fs.fstatSync(fd).size, Buffer.byteLength(content));
  binding.writeFileUtf8(fd, '\n', 0, 0);
  assert.equal(calls.length, 0, 'caller-owned descriptors must never be opened or closed');
  fs.fsyncSync(fd); fs.closeSync(fd); fs.renameSync(tmp, target);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), JSON.parse(content));
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);

  const reader = fs.openSync(target, 'r');
  const prefix = Buffer.alloc(2); fs.readSync(reader, prefix);
  assert.equal(binding.readFileUtf8(reader), fs.readFileSync(target, 'utf8').slice(2));
  assert.equal(binding.readFileUtf8(reader), '', 'read continues from current offset');
  fs.fstatSync(reader); fs.closeSync(reader);
  assert.equal(calls.length, 0);
  assert.throws(() => binding.writeFileUtf8(reader, 'x', 0, 0), { code: 'EBADF' });
  assert.throws(() => binding.readFileUtf8(reader), { code: 'EBADF' });
  const stalled = createFsBinding({ process, sys: {
    fdWrite() { return 0; },
    close() { throw Error('caller-owned fd was closed on a failed write'); },
  } });
  assert.throws(() => stalled.writeFileUtf8(123, 'x', 0, 0), { code: 'EIO', syscall: 'write' });

  const normal = path.join(root, 'normal.txt');
  binding.writeFileUtf8(normal, 'regular path', fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_WRONLY, 0o600);
  assert.equal(binding.readFileUtf8(normal), 'regular path');
  assert.equal(calls.filter(([op]) => op === 'open').length, 1);
  assert.equal(calls.filter(([op]) => op === 'close').length, 1);
  // A real stdin pipe reports size zero but carries bytes. Separate children
  // let real Node readFileSync and the shipped binding each consume identical
  // input from offset zero, without seeking/reopening a pipe or mocking EOF.
  const input = 'stdin partial UTF-8 中文🌙\n'.repeat(10);
  const bindingUrl = new URL('../packages/runtime/node/bindings/fs.js', import.meta.url).href;
  const fromPipe = (useBinding) => {
    const code = `import fs from 'node:fs';
import { createFsBinding } from ${JSON.stringify(bindingUrl)};
const sizeBefore = fs.fstatSync(0).size;
const binding = createFsBinding({ process, sys: {
  open() { throw Error('caller-owned fd was reopened'); },
  close() { throw Error('caller-owned fd was closed'); },
  fstat(fd) { return fs.fstatSync(fd); },
  fdRead(fd, size, position) {
    const bytes = Buffer.alloc(Math.min(size, 7));
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, position < 0 ? null : position));
  },
} });
const value = ${useBinding ? "binding.readFileUtf8(0)" : "fs.readFileSync(0, 'utf8')"};
fs.fstatSync(0);
process.stdout.write(JSON.stringify({ value, sizeBefore, descriptorStillOpen: true }));`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      input, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const nativePipe = fromPipe(false);
  assert.equal(nativePipe.sizeBefore, 0, 'the actual Node stdin descriptor must exercise unknown-size reads');
  assert.equal(nativePipe.value, input);
  assert.deepEqual(fromPipe(true), nativePipe);

  // Empty regular files still answer EOF immediately and keep the caller's fd.
  const empty = path.join(root, 'empty.txt');
  fs.writeFileSync(empty, '');
  const emptyFd = fs.openSync(empty, 'r');
  assert.equal(binding.readFileUtf8(emptyFd), '');
  fs.fstatSync(emptyFd); fs.closeSync(emptyFd);
  console.log('PASS: UTF-8 file fast paths preserve caller-owned descriptors, offsets and atomic replacement');
  console.log('PASS: unknown-size descriptor UTF-8 reads match real Node stdin through partial reads and EOF');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
