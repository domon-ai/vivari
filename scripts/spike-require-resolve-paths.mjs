import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createModuleSystem } from '../packages/runtime/module.js';
import { createNodeModules } from '../packages/runtime/node/loader.js';

// Use the shipped lazy builtin registry, not hand-filled eager names. No syscall
// bindings or builtin factories are invoked to answer a search-path question.
const nodeModules = createNodeModules({ process: { nextTick: process.nextTick, versions: {} } });
const system = createModuleSystem({ fs, path, process,
  builtins: {}, nodeModules });
const require = system.makeRequire('/app/project');
const nativeRequire = createRequire(import.meta.url);
for (const id of ['fs', 'node:fs', 'http', 'node:http', 'stream', 'node:stream', 'node:sqlite']) {
  assert.equal(nodeModules.has(id), true, `${id} comes from the real lazy registry`);
  assert.equal(require.resolve.paths(id), nativeRequire.resolve.paths(id), `${id} matches Node builtin-null`);
}
assert.equal(nodeModules.has('sqlite'), false, 'bare sqlite remains an npm package');
assert.deepEqual(require.resolve.paths('sqlite'), require.resolve.paths('some-package'));
assert.deepEqual(require.resolve.paths('./x'), ['/app/project']);
assert.deepEqual(require.resolve.paths('../x'), ['/app/project']);
assert.deepEqual(require.resolve.paths('some-package'), [
  '/app/project/node_modules', '/app/node_modules', '/node_modules',
]);
assert.throws(() => require.resolve.paths(null), TypeError);
const paths = require.resolve.paths('some-package');
paths.pop();
assert.equal(require.resolve.paths('some-package').length, 3);
console.log('PASS: require.resolve.paths builtin, relative, package and independent results');
