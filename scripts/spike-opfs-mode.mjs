import assert from 'node:assert/strict';
import { createOpfsPersistence } from '../packages/kernel-host/opfs-persistence.js';
import { fakeOpfs, fakeVfs, bytes } from './lib/fake-opfs.mjs';

const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: fakeOpfs() } });
try {
  const original = fakeVfs();
  original.mkdirp('/private');
  original.entries.get('/private').mode = 0o700;
  original.writeFile('/private/credentials.yaml', bytes('synthetic: true'));
  original.entries.get('/private/credentials.yaml').mode = 0o600;
  original.symlink('/private/credentials.yaml', '/private/credential-link');
  const saved = await createOpfsPersistence({ access: original });
  saved.onWrite('/private'); saved.onWrite('/private/credentials.yaml'); saved.onWrite('/private/credential-link');
  await saved.flush();
  const restored = fakeVfs();
  const chmodPaths = [];
  restored.chmod = (path, mode) => { chmodPaths.push(path); restored.entries.get(path).mode = mode; };
  await (await createOpfsPersistence({ access: restored })).restore();
  assert.equal(restored.entries.get('/private').mode, 0o700);
  assert.equal(restored.entries.get('/private/credentials.yaml').mode, 0o600);
  assert.equal(restored.entries.get('/private/credential-link').target, '/private/credentials.yaml');
  assert.deepEqual(chmodPaths, ['/private', '/private/credentials.yaml'], 'symlink permissions must not chmod their target');
  console.log('PASS: OPFS restore retains private directory and credential permissions');
} finally {
  if (previous) Object.defineProperty(globalThis, 'navigator', previous);
  else delete globalThis.navigator;
}
