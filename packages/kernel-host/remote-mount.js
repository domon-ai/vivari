// Immutable HTTP-backed files over the existing in-memory VFS. Only content
// reads suspend; metadata and unrelated clients remain synchronous/serviceable.
const fail = code => { throw Object.assign(new Error(code), { code }); };
const under = (path, root) => path === root || path.startsWith(root + '/');
const digest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');

export function createRemoteMounts(vfs, { fetcher = globalThis.fetch, cache = null } = {}) {
  const roots = new Set(), files = new Map(), loaded = new Set(), pending = new Map(), packs = new Map();
  const stats = { networkRequests: 0, networkBytes: 0, cacheHits: 0, materializedBytes: 0, loadedFiles: 0, totalFiles: 0, cacheWriteErrors: 0, residentPackBytes: 0 };
  const packBudget = 8 * 1024 * 1024;

  function canonical(path, followLast = true) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) fail('EINVAL');
    let parts = path.split('/').filter(Boolean), done = [], links = 0;
    while (parts.length) {
      const part = parts.shift();
      if (part === '..') { done.pop(); continue; }
      if (!part || part === '.') continue;
      const candidate = '/' + [...done, part].join('/');
      let kind;
      try { kind = JSON.parse(vfs.lstat(candidate)).kind; } catch { /* native dispatch reports missing paths */ }
      if (kind === 'file' && parts.length) fail('ENOTDIR');
      if (kind === 'symlink' && (followLast || parts.length)) {
        if (++links > 40) fail('ELOOP');
        const target = vfs.readlink(candidate);
        if (target.startsWith('/')) done = [];
        parts = [...target.split('/'), ...parts];
      } else done.push(part);
    }
    return '/' + done.join('/');
  }
  function owns(path) {
    const resolved = canonical(path);
    return [...roots].some(root => under(resolved, root));
  }
  function assertWritable(path, followLast = true, subtree = false) {
    const resolved = canonical(path, followLast);
    if ([...roots].some(root => under(resolved, root) || subtree && under(root, resolved))) fail('EROFS');
  }
  function metadata(path, raw, follow = true) {
    const entry = files.get(canonical(path, follow));
    if (!entry) return raw;
    const value = JSON.parse(raw);
    return JSON.stringify({ ...value, size: entry.size, mtimeMs: 0 });
  }
  async function readBody(response, size) {
    if (!response.ok || !response.body) fail('EIO');
    const reader = response.body.getReader(), chunks = [];
    let length = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.length;
        if (length > size) fail('EIO');
        chunks.push(next.value);
      }
      if (length !== size) fail('EIO');
      const bytes = new Uint8Array(length);
      let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
      return bytes;
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  async function body(entry) {
    if (cache) {
      try {
        const cached = await cache.get(entry.sha256);
        if (cached && cached.length === entry.size && await digest(cached) === entry.sha256) {
          stats.cacheHits++; return cached;
        }
        if (cached) await cache.delete(entry.sha256);
      } catch { /* an unavailable persistent cache is not an unavailable filesystem */ }
    }
    stats.networkRequests++;
    const response = await fetcher(new URL('objects/' + entry.sha256, entry.baseUrl).href, {
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    const bytes = await readBody(response, entry.size);
    stats.networkBytes += bytes.length;
    if (await digest(bytes) !== entry.sha256) fail('EIO');
    if (cache) try { await cache.put(entry.sha256, bytes); } catch { stats.cacheWriteErrors++; }
    return bytes;
  }
  function ensure(path) {
    const resolved = canonical(path), entry = files.get(resolved);
    if (!entry || loaded.has(resolved)) return undefined;
    const object = entry.pack ? { ...entry.pack, baseUrl: entry.baseUrl } : entry;
    const key = object.sha256;
    let acquisition;
    if (entry.pack && packs.has(key)) {
      const bytes = packs.get(key);
      packs.delete(key); packs.set(key, bytes);
      acquisition = Promise.resolve(bytes);
    } else {
      if (!pending.has(key)) pending.set(key, body(object).then(bytes => {
        if (entry.pack && !packs.has(key)) {
          packs.set(key, bytes); stats.residentPackBytes += bytes.length;
          while (stats.residentPackBytes > packBudget) {
            const oldest = packs.keys().next().value;
            stats.residentPackBytes -= packs.get(oldest).length; packs.delete(oldest);
          }
        }
        return bytes;
      }).finally(() => pending.delete(key)));
      acquisition = pending.get(key);
    }
    return acquisition.then(async objectBytes => {
      if (objectBytes.length !== object.size) fail('EIO');
      const bytes = entry.pack ? objectBytes.subarray(entry.pack.offset, entry.pack.offset + entry.size) : objectBytes;
      if (bytes.length !== entry.size || entry.pack && await digest(bytes) !== entry.sha256) fail('EIO');
      if (loaded.has(resolved)) return;
      vfs.write_file(resolved, bytes);
      loaded.add(resolved); stats.loadedFiles++; stats.materializedBytes += bytes.length;
    }).catch(() => fail('EIO'));
  }
  function mount(manifest, { mountPoint, baseUrl }) {
    const root = canonical(mountPoint);
    if (root === '/' || [...roots].some(other => under(root, other) || under(other, root))) fail('EINVAL');
    const base = new URL(baseUrl);
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))) fail('EINVAL');
    if (base.username || base.password || base.search || base.hash || !base.pathname.endsWith('/')) fail('EINVAL');
    if (manifest?.version !== 1 || !/^[a-f0-9]{64}$/.test(manifest.imageId) || !Array.isArray(manifest.entries)) fail('EINVAL');
    if (vfs.exists(root)) fail('EEXIST');
    const paths = new Map();
    for (const e of manifest.entries) {
      if (typeof e.path !== 'string' || !e.path || e.path.split('/').some(p => !p || p === '.' || p === '..') || e.path.includes('\0') || paths.has(e.path)) fail('EINVAL');
      if (!['file', 'dir', 'symlink'].includes(e.kind) || !Number.isInteger(e.mode) || e.mode < 0 || e.mode > 0o7777) fail('EINVAL');
      if (e.kind === 'file' && (!Number.isSafeInteger(e.size) || e.size < 0 || e.size > 512 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(e.sha256))) fail('EINVAL');
      if (e.pack !== undefined && (e.kind !== 'file' || !e.pack || !/^[a-f0-9]{64}$/.test(e.pack.sha256) || !Number.isSafeInteger(e.pack.size) || e.pack.size <= 0 || e.pack.size > 1024 * 1024 || !Number.isSafeInteger(e.pack.offset) || e.pack.offset < 0 || e.pack.offset + e.size > e.pack.size)) fail('EINVAL');
      if (e.kind === 'symlink') {
        if (typeof e.target !== 'string' || !e.target || e.target.startsWith('/') || e.target.includes('\0')) fail('EINVAL');
        let depth = e.path.split('/').length - 1;
        for (const p of e.target.split('/')) { if (p === '..') depth--; else if (p && p !== '.') depth++; if (depth < 0) fail('EINVAL'); }
      }
      paths.set(e.path, e);
    }
    for (const e of paths.values()) {
      let parent = e.path.slice(0, e.path.lastIndexOf('/'));
      if (!e.path.includes('/')) parent = '';
      if (parent && paths.get(parent)?.kind !== 'dir') fail('EINVAL');
    }
    vfs.mkdir(root, true);
    for (const e of [...paths.values()].filter(e => e.kind === 'dir').sort((a, b) => a.path.length - b.path.length)) vfs.mkdir(root + '/' + e.path, true);
    for (const e of paths.values()) {
      const path = root + '/' + e.path;
      if (e.kind === 'file') {
        vfs.write_file(path, new Uint8Array());
        files.set(path, { ...e, baseUrl: base.href }); stats.totalFiles++;
      } else if (e.kind === 'symlink') vfs.symlink(e.target, path);
      if (typeof vfs.set_mode === 'function') vfs.set_mode(path, e.mode, false);
    }
    roots.add(root);
    return { imageId: manifest.imageId, mountPoint: root, files: [...paths.values()].filter(e => e.kind === 'file').length };
  }
  return { mount, ensure, metadata, owns, assertWritable, canonical, stats: () => ({ ...stats }) };
}

export async function browserRemoteCache() {
  if (!globalThis.caches) return null;
  const store = await caches.open('vivari-remote-vfs-v1');
  const key = hash => new URL('/__vivari_content_cache__/' + hash, globalThis.location.origin).href;
  return {
    async get(hash) { const response = await store.match(key(hash)); return response ? new Uint8Array(await response.arrayBuffer()) : null; },
    async put(hash, bytes) { await store.put(key(hash), new Response(bytes)); },
    async delete(hash) { await store.delete(key(hash)); },
  };
}
