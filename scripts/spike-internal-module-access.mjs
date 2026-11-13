import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createModuleSystem } from '../packages/runtime/module.js';
import { createInternalModuleAccess } from '../packages/runtime/node/internal-modules.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vivari-internals-'));
try {
  fs.writeFileSync(path.join(root, 'value.cjs'), 'module.exports={value:42}');
  const { Module } = createModuleSystem({ fs, path, process, builtins: { 'node:fs': fs }, nodeModules: { has: () => false } });
  const access = createInternalModuleAccess({ Module, path, pathToFileURL, fileURLToPath });
  const loader = access.requireBuiltin('internal/modules/esm/loader').getOrInitializeCascadedLoader();
  const parent = pathToFileURL(path.join(root, 'entry.mjs')).href;
  assert.equal(loader.resolveSync(parent, { specifier: './value.cjs' }).url, pathToFileURL(path.join(root, 'value.cjs')).href);
  assert.equal(loader.resolveSync(parent, { specifier: './value.cjs' }).format, 'commonjs');
  assert.equal((await loader.import('./value.cjs', parent)).default.value, 42);
  assert.equal(access.requireBuiltin('internal/modules/cjs/loader').Module, Module);
  assert.equal(loader.resolveSync(parent, { specifier: 'node:fs' }).format, 'builtin');
  assert.throws(() => access.requireBuiltin('internal/unknown'), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
  assert.throws(() => loader.getOrCreateModuleJob(), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
  console.log('PASS: internal-module facade uses guest resolution and rejects unsupported jobs');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
