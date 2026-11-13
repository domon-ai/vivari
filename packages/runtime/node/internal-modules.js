// A loader-backed subset, not access to browser-host or native Node internals.
export function createInternalModuleAccess({ Module, path, pathToFileURL, fileURLToPath }) {
  const unavailable = (id) => {
    throw Object.assign(new Error(`Node internal module operation unavailable in Vivari: ${id}`), {
      code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM',
    });
  };
  // Keep the guest's require-oriented resolution; this is not a native ESM
  // resolver or a second conditional-exports implementation.
  const nativeResolve = Module._resolveFilename;
  const conditions = ['node', 'import', 'module-sync', 'node-addons'];
  const parentOf = (parentURL) => ({ filename: parentURL ? fileURLToPath(parentURL) : path.join(process.cwd(), '__entry__.js') });
  const resolve = (specifier, parentURL) => {
    const request = specifier.startsWith('file:') ? fileURLToPath(specifier) : specifier;
    const id = nativeResolve.call(Module, request, parentOf(parentURL), false);
    const builtin = !id.startsWith('/');
    return { url: builtin ? (id.startsWith('node:') ? id : `node:${id}`) : pathToFileURL(id).href,
      format: builtin ? 'builtin' : id.endsWith('.json') ? 'json' : id.endsWith('.cjs') ? 'commonjs' : 'module' };
  };
  const loader = {
    loadCache: new Map(),
    resolveSync(parentURL, request) { return resolve(request.specifier, parentURL); },
    async import(specifier, parentURL) {
      const target = loader.resolveSync(parentURL, { specifier });
      const id = target.url.startsWith('file:') ? fileURLToPath(target.url) : target.url;
      const exports = Module._load(id, parentOf(parentURL), false);
      const pending = Module._cache[id]?.evaluating;
      if (pending) await pending;
      return exports?.__esModule ? exports : { ...exports, default: exports };
    },
    getOrCreateModuleJob() { return unavailable('getOrCreateModuleJob'); },
  };
  const modules = new Map([
    ['internal/modules/esm/loader', { getOrInitializeCascadedLoader: () => loader }],
    ['internal/modules/cjs/loader', { Module }],
    ['internal/modules/helpers', { getCjsConditions: () => new Set(['require', 'node', 'node-addons']) }],
    ['internal/modules/esm/utils', { getDefaultConditions: () => [...conditions] }],
    ['internal/modules/esm/resolve', { defaultResolve: (specifier, context) => resolve(specifier, context.parentURL) }],
  ]);
  return { requireBuiltin(id) { return modules.get(id) ?? unavailable(id); } };
}
