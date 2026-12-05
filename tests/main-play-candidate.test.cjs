const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const {buildSync} = require('esbuild');
const {createHash, generateKeyPairSync, sign} = require('node:crypto');

const root = path.resolve(__dirname, '..');
const candidateRoot = path.join(root, 'in-memory-candidate');
const keyId = 'main-play-test-publisher';
const keys = generateKeyPairSync('ed25519');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = Buffer.from('owned pilot payload');
const nativeTargets = [
  'Data/SKSE/Plugins/MpClientPlugin.dll',
  'Data/SKSE/Plugins/SkyrimPlatform.dll',
  'Data/Platform/Distribution/RuntimeDependencies/SkyrimPlatformImpl.dll',
  'Data/Platform/Plugins/skymp5-client.js',
  'Data/SKSE/Plugins/versionlib-1-6-1170-0.bin',
];

function fixture() {
  const generatedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const shared = {owner: 'kaktv2016', repo: 'frostveil-distribution', tag: 'pack-v1.0.11'};
  const external = nativeTargets.map(target => ({path: target, size: 1, sha256: sha('native'), componentId: 'client', ownership: 'external-install', permission: 'external', role: 'client', required: true, distribution: 'external-only'}));
  const packaged = {path: 'Data/Frostveil/readme.txt', size: bytes.length, sha256: sha(bytes), componentId: 'owned', ownership: 'custom-rp', permission: 'owned', role: 'configuration', required: true, distribution: 'allowed', package: {...shared, assetName: 'notice.txt', assetId: 101, size: bytes.length, sha256: sha(bytes), componentId: 'owned', packVersion: '1.0.11', rights: {kind: 'owned', evidence: 'in-memory fixture', scope: 'redistribution', reviewer: 'frostveil'}}};
  const manifest = {schemaVersion: 1, packId: 'frostveil-rp-pack', packVersion: '1.0.11', channel: 'stable', generatedAt, minimumLauncherVersion: '0.1.31', requiredSkyrimRuntime: '1.6.1170.0', requiredSKSEVersion: '2.2.6.0', requiredSkyMPClientVersion: 'test-client', skyMPClientRequirements: {identity: 'test-client', nativeFiles: nativeTargets}, serverProfileId: 'local-7777', serverProfileVersion: '1.0.11', components: [{id: 'client', name: 'External client', category: 'external-only', required: true, dependencies: []}, {id: 'owned', name: 'Owned content', category: 'developer-owned', required: true, dependencies: []}], files: [...external, packaged], requiredPlugins: [], distribution: {source: 'signed-release', release: shared}, signing: {algorithm: 'Ed25519', keyId}};
  const server = {schemaVersion: 1, id: 'local-7777', version: '1.0.11', packId: manifest.packId, packVersion: manifest.packVersion, runtime: manifest.requiredSkyrimRuntime, skseVersion: manifest.requiredSKSEVersion, clientIdentity: manifest.requiredSkyMPClientVersion, generatedAt, expiresAt, source: 'offline-skymp-export', engineCommit: 'a'.repeat(40), plugins: [], archives: [], limitations: []};
  const official = ['SkyrimSE.exe', 'Data/Skyrim.esm', 'Data/Update.esm', 'Data/Dawnguard.esm', 'Data/HearthFires.esm', 'Data/Dragonborn.esm', 'Data/Skyrim - Meshes.bsa'];
  const runtime = {schemaVersion: 1, kind: 'frostveil-steam-runtime', runtime: '1.6.1170.0', appId: '489830', language: 'english', createdAt: generatedAt, expiresAt, depots: ['489831', '489832', '489833'].map(id => ({id, manifest: '1914580699073641964'})), files: official.map(target => ({path: target, size: 1, sha256: sha('official'), depot: '489833'})), creations: [], managedFiles: [], pluginOrder: [], configuration: {pluginsBase64: '', loadorderBase64: ''}, helper: {version: '3.4.0', size: 1, sha256: sha('helper')}, acquisition: {verified: true, receiptSha256: sha('receipt')}};
  const envelope = body => {
    const payload = Buffer.from(JSON.stringify(body));
    return {keyId, payloadBase64: payload.toString('base64'), signatureBase64: sign(null, payload, keys.privateKey).toString('base64')};
  };
  const release = {id: 1, tag_name: shared.tag, draft: false, prerelease: false, immutable: false, published_at: generatedAt, body: 'Local candidate', assets: [{id: 101, name: 'notice.txt', size: bytes.length, state: 'uploaded', digest: 'sha256:' + sha(bytes)}]};
  const files = new Map();
  const put = (name, value) => files.set(path.join(candidateRoot, name), Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)));
  const refresh = () => {
    put('main-play-7777.runtime.json', envelope(runtime));
    put('main-play-7777.pack.json', envelope({manifest, server}));
    put('main-play-7777.release.json', release);
    put('main-play-7777.asset-notice.txt', bytes);
  };
  refresh();
  return {files, put, refresh, runtime, manifest, server, release};
}

function load(f) {
  const compiled = buildSync({stdin: {contents: "export {loadMainPlayCandidate} from './src/main/distribution/main-play-candidate';export {productionSource} from './src/main/distribution/policy';", resolveDir: root}, bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external'}).outputFiles[0].text;
  const redirects = new Set();
  const hardlinks = new Set();
  const oversized = new Set();
  const identities = new Map();
  let onRead;
  const canonical = name => path.resolve(name);
  const stat = name => {
    name = canonical(name);
    const value = f.files.get(name);
    return {dev: 1, ino: identities.get(name) ?? name, nlink: hardlinks.has(name) ? 2 : 1, size: oversized.has(name) ? 100 * 1024 * 1024 : value?.length ?? 0, mtimeMs: 1, isSymbolicLink: () => redirects.has(name), isFile: () => value !== undefined, isDirectory: () => value === undefined};
  };
  const promises = {
    lstat: async name => stat(name), stat: async name => stat(name), realpath: async name => canonical(name),
    open: async name => {
      name = canonical(name);
      const content = f.files.get(name);
      if (!content) throw Object.assign(Error('Missing file'), {code: 'ENOENT'});
      const openedStat = stat(name);
      return {stat: async () => openedStat, read: async (buffer, offset, length, position) => {
        onRead?.(name);
        return {bytesRead: content.copy(buffer, offset, position, position + length), buffer};
      }, close: async () => {}};
    },
  };
  const holder = {exports: {}};
  const requireMock = name => name === 'node:fs/promises' ? promises : require(name);
  vm.runInNewContext('(function(require,module,exports){' + compiled + '\n})', {Buffer, URL, Date, process, console, structuredClone})(requireMock, holder, holder.exports);
  // Test-only isolated module instance. Real production trust is never modified.
  holder.exports.productionSource.keys = {[keyId]: {publicKey: keys.publicKey.export({format: 'pem', type: 'spki'}).toString(), environment: 'production', revoked: false}};
  return {...holder.exports, redirects, hardlinks, oversized, identities, setOnRead(callback) { onRead = callback; }};
}

test('local intake uses real signature validators and authenticates assets on every read', async () => {
  const f = fixture(), api = load(f), candidate = await api.loadMainPlayCandidate(candidateRoot);
  assert.equal(candidate.runtime.runtime, '1.6.1170.0');
  assert.equal(candidate.bundle.manifest.packVersion, '1.0.11');
  assert.deepEqual(await candidate.readAsset('notice.txt'), bytes);
  await assert.rejects(candidate.readAsset('../notice.txt'));
  await assert.rejects(candidate.readAsset('unknown.txt'));
  f.put('main-play-7777.asset-notice.txt', Buffer.alloc(bytes.length, 0));
  await assert.rejects(candidate.readAsset('notice.txt'), /hash|identity/i);
});

test('runtime and pack signatures, current expiry and release binding fail closed', async () => {
  for (const mutation of ['runtime-signature', 'pack-signature', 'runtime-expiry', 'pack-expiry', 'release-binding']) {
    const f = fixture();
    if (mutation === 'runtime-expiry') { f.runtime.expiresAt = '2020-01-01T00:00:00.000Z'; f.refresh(); }
    if (mutation === 'pack-expiry') { f.server.generatedAt = '2020-01-01T00:00:00.000Z'; f.server.expiresAt = '2020-01-02T00:00:00.000Z'; f.refresh(); }
    if (mutation === 'release-binding') { f.release.tag_name = 'pack-v9.0.0'; f.refresh(); }
    if (mutation.endsWith('signature')) {
      const name = mutation.startsWith('runtime') ? 'main-play-7777.runtime.json' : 'main-play-7777.pack.json';
      const signed = JSON.parse(f.files.get(path.join(candidateRoot, name)));
      signed.signatureBase64 = Buffer.alloc(64).toString('base64'); f.put(name, signed);
    }
    await assert.rejects(load(f).loadMainPlayCandidate(candidateRoot), undefined, mutation);
  }
});

test('candidate files reject redirected paths, hardlinks, excessive sizes and relative roots', async () => {
  for (const rejection of ['redirect', 'hardlink', 'size']) {
    const f = fixture(), api = load(f), target = path.join(candidateRoot, 'main-play-7777.runtime.json');
    if (rejection === 'redirect') api.redirects.add(target);
    if (rejection === 'hardlink') api.hardlinks.add(target);
    if (rejection === 'size') api.oversized.add(target);
    await assert.rejects(api.loadMainPlayCandidate(candidateRoot), undefined, rejection);
  }
  await assert.rejects(load(fixture()).loadMainPlayCandidate('relative-candidate'));
});

test('asset metadata is captured from the signed candidate and runtime expiry is rechecked', async () => {
  const f = fixture(), api = load(f), candidate = await api.loadMainPlayCandidate(candidateRoot);
  try { candidate.bundle.packages[0].assetName = 'other.txt'; } catch {}
  assert.deepEqual(await candidate.readAsset('notice.txt'), bytes);
  await assert.rejects(candidate.readAsset('other.txt'));
  const f2 = fixture(), api2 = load(f2), candidate2 = await api2.loadMainPlayCandidate(candidateRoot);
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 7200000;
    await assert.rejects(candidate2.readAsset('notice.txt'), /expired|stale/i);
  } finally { Date.now = originalNow; }
});

test('candidate path replacement during an asset read is rejected', async () => {
  const f = fixture(), api = load(f), candidate = await api.loadMainPlayCandidate(candidateRoot);
  const assetPath = path.join(candidateRoot, 'main-play-7777.asset-notice.txt');
  api.setOnRead(name => { if (name === assetPath) api.identities.set(name, 'replacement-inode'); });
  await assert.rejects(candidate.readAsset('notice.txt'), /identity changed/i);
});
