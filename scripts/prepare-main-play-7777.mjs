// Local operator entry. Default verification reads known paths and opens no key.
// The explicit --prepare operation signs with the existing pinned Ed25519 identity.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import Module from 'node:module';
import {createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify} from 'node:crypto';
import {build} from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const privateRoot = path.join(os.homedir(), 'AppData/Local/FrostveilWorkflow/private-candidates/launcher-v2-p0');
const game = 'D:/Steam/steamapps/common/Skyrim Special Edition';
const config = path.join(os.homedir(), 'AppData/Local/Skyrim Special Edition');
const sky = path.resolve(root, '../skymp');
const archiveRoot = path.join(privateRoot, 'w14-content-preparation-20261118');
const ownedRoot = path.join(root, '.local/production-candidates/modpack-pack-v1.0.6');
const clientPath = 'Data/Platform/Plugins/skymp5-client.js';
const clientName = 'skymp5-client.js';
const clientAsset = 'main-play-7777.asset-' + clientName;
const oldClientHash = '67cec3774049606e635af3f4b6c84abe87a24ddc53d7392db9badb60a9fb69e6';
const expectedPluginsHash = '8202590a9b49a1ed6deda6b20ed285407a1ee796f5472dfd4ef0383ec6e15c30';
const expectedLoadorderHash = '48aa3d3148c5ce39aba51ac4e9e772d4aef178d1ac32f71ff737582d916d2f9b';
const version = '1.0.11';
const tag = 'pack-v' + version;
const prefix = 'main-play-7777.';
const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const missingPaths = new Set([
  'Data/Frostveil/settings.json', 'Data/Frostveil/readme.txt',
  'Data/Interface/Frostveil/hud-reference.html',
  'Data/meshes/Frostveil/Courier/column_amber.nif',
  'Data/textures/Frostveil/Courier/amber_beam.dds',
  'Data/textures/Frostveil/Courier/amber_ring.dds',
].map(name => name.toLowerCase()));

async function loadCore() {
  const result = await build({stdin: {contents: [
    "export {productionSource, authenticateRelease, canonicalBytes} from './src/main/distribution/policy';",
    "export {authenticateRuntimeCohort} from './src/main/runtime/policy';",
    "export {verifyEnvelope} from './src/main/modpack/trust';",
    "export {validateManifest, validateServerProfile} from './src/main/modpack/schema';",
    "export {safeFile, noLinks, hashFile} from './src/main/files';",
    "export {helperPin} from './src/main/runtime/depot';",
    "export {MetadataStore} from './src/main/installer/metadata';",
    "export {adoptRealTarget} from './src/main/installer/managed-target';",
  ].join('\n'), resolveDir: root}, bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external'});
  const filename = path.join(root, 'main-play-preparation-in-memory.cjs');
  const compiled = new Module(filename);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(root);
  compiled._compile(result.outputFiles[0].text, filename);
  return compiled.exports;
}

async function main() {
  const args = process.argv.slice(2);
  const prepare = args[0] === '--prepare';
  const plan = args[0] === '--plan';
  assert.ok(args.length === 0 || args.length === 1 && args[0] === '--verify' ||
    args.length === 3 && (prepare || plan) && args[1] === '--client-sha256' && /^[a-f0-9]{64}$/.test(args[2]),
  'Use --verify or --plan/--prepare --client-sha256 <reviewed-new-client-sha256>');
  const core = await loadCore();

  async function bytes(rootPath, name, max = 6 * 1024 * 1024) {
    const file = await core.safeFile(rootPath, name);
    const before = await fs.lstat(file);
    assert.ok(before.isFile() && before.nlink === 1 && before.size <= max, 'Unsafe or oversized input: ' + name);
    const value = await fs.readFile(file);
    const after = await fs.lstat(file);
    assert.ok(value.length === before.size && before.dev === after.dev && before.ino === after.ino &&
      before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && after.nlink === 1,
    'Input changed while reading: ' + name);
    return value;
  }

  async function fingerprint(rootPath, name, expected) {
    const file = await core.safeFile(rootPath, name);
    const before = await fs.lstat(file);
    assert.ok(before.isFile() && before.nlink === 1, 'Input links rejected: ' + name);
    const actual = await core.hashFile(file, 8 * 1024 ** 3);
    const after = await fs.lstat(file);
    assert.ok(before.dev === after.dev && before.ino === after.ino && before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs && after.nlink === 1, 'Input changed while hashing: ' + name);
    if (expected) assert.deepEqual(actual, {size: expected.size, sha256: expected.sha256}, 'File identity mismatch: ' + name);
    return actual;
  }

  // Expired inputs are authenticated historical records only. Their expired
  // signatures do not grant an install capability to this tool or the Launcher.
  const archivedRuntimeBytes = await bytes(archiveRoot, 'runtime.json');
  assert.equal(digest(archivedRuntimeBytes), 'fa7523b32a57c517f0c54efd9037616330955a2c2758db59b68cebfe22ab76c9');
  const envelope = JSON.parse(archivedRuntimeBytes);
  const pin = core.productionSource.keys[envelope.keyId];
  assert.ok(pin && pin.environment === 'production' && !pin.revoked);
  const historicalBytes = Buffer.from(envelope.payloadBase64, 'base64');
  assert.equal(historicalBytes.toString('base64'), envelope.payloadBase64);
  assert.ok(verify(null, historicalBytes, createPublicKey(pin.publicKey), Buffer.from(envelope.signatureBase64, 'base64')),
    'Archived runtime signature invalid');
  const historicalRuntime = JSON.parse(historicalBytes);
  assert.equal(historicalRuntime.files.length, 44);
  assert.equal(historicalRuntime.managedFiles.length, 7390);
  const keys = Object.fromEntries(Object.entries(core.productionSource.keys).map(([id, value]) => [id, value.publicKey]));
  const oldBundle = core.verifyEnvelope(JSON.parse(await bytes(archiveRoot, 'assets/202611180199')), keys, []);
  const ownedBundle = core.verifyEnvelope(JSON.parse(await bytes(ownedRoot, 'candidate-envelope.json')), keys, []);
  assert.equal(oldBundle.trust, 'AUTHENTICATED');
  assert.equal(ownedBundle.trust, 'AUTHENTICATED');
  assert.equal(oldBundle.manifest.packVersion, '1.0.10');
  assert.equal(ownedBundle.manifest.packVersion, '1.0.6');

  const receiptBytes = await bytes(root, '.local/runtime-normalization/acquisition-receipt.json');
  const receipt = JSON.parse(receiptBytes);
  assert.equal(digest(receiptBytes), historicalRuntime.acquisition.receiptSha256);
  assert.equal(receipt.runtime, '1.6.1170.0');
  assert.equal(receipt.depots.length, 3);
  assert.ok(receipt.depots.every(depot => depot.exitCode === 0));
  assert.deepEqual(receipt.files, historicalRuntime.files);
  assert.deepEqual(receipt.depots.map(({id, manifest}) => ({id, manifest})), historicalRuntime.depots);
  assert.deepEqual(historicalRuntime.helper, {version: core.helperPin.version, size: core.helperPin.size, sha256: core.helperPin.sha256});

  await core.noLinks(privateRoot);
  assert.ok((await fs.stat(privateRoot)).isDirectory());
  const [canonicalGame, canonicalConfig, storage] = await Promise.all([
    fs.realpath(game), fs.realpath(config), fs.realpath(path.join(os.homedir(), 'AppData/Local/SkyrimRPLauncher')),
  ]);
  const installationRoot = path.join(storage, 'managed-installations', digest(canonicalGame.toLowerCase() + '\n' + canonicalConfig.toLowerCase()));
  const store = await core.MetadataStore.recover(installationRoot, (directory, grant) =>
    core.adoptRealTarget(directory, grant, game, config, {ready:true,runtime:'1.6.1170.0'}));
  const legacy = await store.read('runtime-preparation/journal.json');
  assert.equal(legacy.state, 'modpack', 'Expected the audited legacy modpack recovery state');
  const legacyDigest = digest(JSON.stringify(legacy));
  const runtime = structuredClone(historicalRuntime);
  const managed = new Map(runtime.managedFiles.map(file => [file.path.toLowerCase(), file]));
  for (const file of runtime.files) await fingerprint(game, file.path, file);
  let matchedManaged = 0;
  const payloads = new Map();
  for (const file of runtime.managedFiles) {
    if (missingPaths.has(file.path.toLowerCase())) {
      await assert.rejects(fs.lstat(path.join(game, file.path)), {code: 'ENOENT'}, 'Expected missing-only repair target: ' + file.path);
      const owned = ownedBundle.manifest.files.find(item => item.path.toLowerCase() === file.path.toLowerCase());
      assert.ok(owned?.package && owned.ownership === 'custom-rp' && owned.package.rights.kind === 'owned');
      assert.equal(owned.size, file.size);
      assert.equal(owned.sha256, file.sha256);
      const payload = await bytes(path.join(ownedRoot, 'reviewed-content'), owned.package.assetName, 32 * 1024 * 1024);
      assert.equal(payload.length, file.size);
      assert.equal(digest(payload), file.sha256);
      payloads.set(file.path.toLowerCase(), {name: owned.package.assetName, bytes: payload, rights: owned.package.rights});
    } else {
      await fingerprint(game, file.path, file);
      matchedManaged++;
    }
  }
  assert.equal(matchedManaged, 7384);
  assert.equal(payloads.size, 6);
  assert.equal(managed.get(clientPath.toLowerCase()).sha256, oldClientHash);
  await fingerprint(path.join(sky, 'build/dist/client'), clientPath, managed.get(clientPath.toLowerCase()));
  const plugins = await bytes(config, 'plugins.txt', 1024 * 1024);
  const loadorder = await bytes(config, 'loadorder.txt', 1024 * 1024);
  assert.equal(digest(plugins), expectedPluginsHash, 'Installed activation differs from reviewed profile');
  assert.equal(digest(loadorder), expectedLoadorderHash, 'Installed loadorder differs from reviewed profile');
  runtime.configuration = {pluginsBase64: plugins.toString('base64'), loadorderBase64: loadorder.toString('base64')};
  runtime.pluginOrder = plugins.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.startsWith('*')).map(line => line.slice(1));

  const serverRoot = path.join(sky, 'build/dist/server');
  const settingsBytes = await bytes(serverRoot, 'server-settings.json');
  const settings = JSON.parse(settingsBytes);
  assert.equal(settings.listenHost, '127.0.0.1');
  assert.equal(settings.uiListenHost, '127.0.0.1');
  assert.equal(settings.offlineMode, true);
  assert.equal(settings.enableConsoleCommandsForAll, false);
  assert.equal(settings.port, 7777);
  assert.ok(!settings.additionalServerSettings || Array.isArray(settings.additionalServerSettings) && settings.additionalServerSettings.length === 0,
    'Additional server settings require resolved identity evidence');
  assert.equal(settings.loadOrder.length, oldBundle.server.plugins.length);
  for (const [index, serverPlugin] of oldBundle.server.plugins.entries()) {
    const filename = settings.loadOrder[index];
    assert.equal(path.basename(filename).toLowerCase(), serverPlugin.filename.toLowerCase());
    const relative = path.relative(serverRoot, path.resolve(serverRoot, filename)).split(path.sep).join('/');
    await fingerprint(serverRoot, relative, serverPlugin);
    await fingerprint(game, 'Data/' + serverPlugin.filename, serverPlugin);
  }
  const entry = await fingerprint(serverRoot, 'dist_back/skymp5-server.js');
  const native = await fingerprint(serverRoot, 'scam_native.node');
  const summary = {mode: prepare ? 'prepare' : plan ? 'plan' : 'verify', officialFiles: runtime.files.length, unchangedManagedFiles: matchedManaged,
    missingOwnedFiles: payloads.size, runtimeCopies: 0, gameWrites: 0, published: false,
    originalClientSha256: oldClientHash, serverEntrySha256: entry.sha256, serverNativeSha256: native.sha256,
    settingsSha256: digest(settingsBytes), legacyJournalSha256: legacyDigest};
  if (!prepare && !plan) {
    console.log(JSON.stringify(summary));
    return;
  }

  const newClient = await bytes(privateRoot, clientAsset, 32 * 1024 * 1024);
  assert.equal(digest(newClient), args[2], 'Candidate client differs from the reviewed build');
  assert.notEqual(args[2], oldClientHash, 'New main-server mapping build required');
  const client = managed.get(clientPath.toLowerCase());
  client.size = newClient.length;
  client.sha256 = args[2];
  payloads.set(clientPath.toLowerCase(), {name: clientName, bytes: newClient, rights: {
    kind: 'owned', evidence: 'Owner-approved local main SkyMP build. GPL-3.0 source retained in the main project.', scope: 'redistribution', reviewer: 'codex',
  }});
  const generatedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 7 * 86400000 - 1000).toISOString();
  runtime.createdAt = generatedAt;
  runtime.expiresAt = expiresAt;
  const manifest = structuredClone(oldBundle.manifest);
  const server = structuredClone(oldBundle.server);
  manifest.packVersion = version;
  manifest.generatedAt = generatedAt;
  manifest.minimumLauncherVersion = '0.1.31';
  manifest.serverProfileVersion = version;
  manifest.distribution.release.tag = tag;
  manifest.requiredSkyMPClientVersion = 'main-7777-' + args[2].slice(0, 16);
  manifest.skyMPClientRequirements.identity = manifest.requiredSkyMPClientVersion;
  manifest.components.push({id: 'main-7777-client', name: 'Frostveil main 7777 client mapping', category: 'developer-owned', required: true, dependencies: ['client']});
  let nextId = 202611270100;
  for (const file of manifest.files) {
    const approved = managed.get(file.path.toLowerCase()) ?? runtime.files.find(item => item.path.toLowerCase() === file.path.toLowerCase());
    assert.ok(approved, 'Pack file is outside the verified runtime inventory: ' + file.path);
    file.size = approved.size;
    file.sha256 = approved.sha256;
    delete file.url;
    delete file.package;
    const payload = payloads.get(file.path.toLowerCase());
    if (payload) {
      if (file.path.toLowerCase() === clientPath.toLowerCase()) file.componentId = 'main-7777-client';
      file.distribution = 'allowed';
      file.ownership = 'custom-rp';
      file.permission = payload.rights.evidence;
      file.package = {owner: 'kaktv2016', repo: 'frostveil-distribution', tag, assetName: payload.name,
        assetId: nextId++, size: file.size, sha256: file.sha256, componentId: file.componentId, packVersion: version, rights: payload.rights};
    } else {
      file.distribution = 'external-only';
    }
  }
  assert.equal(manifest.files.filter(file => file.package).length, 7);
  server.version = version;
  server.packVersion = version;
  server.clientIdentity = manifest.requiredSkyMPClientVersion;
  server.generatedAt = generatedAt;
  server.expiresAt = expiresAt;
  server.limitations = [
    'Private owner-local preparation. Live 7777 join and native acceptance require the named build test.',
    'Historical exporter source pin; exact native-build source provenance unverified.',
    'main-7777:server-entry-sha256=' + entry.sha256,
    'main-7777:server-native-sha256=' + native.sha256,
    'main-7777:settings-sha256=' + digest(settingsBytes),
    'main-7777:legacy-journal-sha256=' + legacyDigest,
    'The embedded main-7777 client verifies shared plugin fingerprints and maps static full FormIDs. Server plugin order remains the observed six-entry order.',
    'Synthetic local asset IDs bind owner-local files only. No GitHub release or public channel has been published.',
  ];
  core.validateManifest(manifest);
  core.validateServerProfile(server);
  const release = {id: 202611270011, tag_name: tag, draft: false, prerelease: false, immutable: true,
    published_at: generatedAt, body: 'Owner-authorized local candidate only. No public publication.',
    assets: manifest.files.filter(file => file.package).map(file => ({id: file.package.assetId,
      name: file.package.assetName, size: file.size, state: 'uploaded', digest: 'sha256:' + file.sha256}))};

  if (plan) {
    console.log(JSON.stringify({...summary, signed: false, packVersion: version, expiresAt,
      newClientSha256: args[2], plannedPayloads: payloads.size,
      unsignedProfileHash: digest(core.canonicalBytes({manifest, server})),
      assetBytes: [...payloads.values()].reduce((sum, payload) => sum + payload.bytes.length, 0)}));
    return;
  }

  // All game/source checks precede key access. Never create a key or choose a new trust root.
  const privateKeyFile = path.join(os.homedir(), '.codex/frostveil-signing/production-candidates-20261016/modpack-publisher-private.pem');
  await core.noLinks(privateKeyFile);
  const privateKey = createPrivateKey(await fs.readFile(privateKeyFile));
  assert.equal(createPublicKey(privateKey).export({format: 'pem', type: 'spki'}).toString(), pin.publicKey);
  assert.equal(privateKey.asymmetricKeyType, 'ed25519');
  const seal = bytes => ({keyId: envelope.keyId, payloadBase64: bytes.toString('base64'), signatureBase64: sign(null, bytes, privateKey).toString('base64')});
  const signedRuntime = seal(Buffer.from(JSON.stringify(runtime)));
  const signedPack = seal(core.canonicalBytes({manifest, server}));
  core.authenticateRuntimeCohort(signedRuntime);
  const checked = core.authenticateRelease(signedPack, core.productionSource, release);
  const outputs = payloads.size ? [...payloads.values()].filter(payload => payload.name !== clientName).map(payload => ({name: prefix + 'asset-' + payload.name, bytes: payload.bytes})) : [];
  outputs.push({name: prefix + 'runtime.json', bytes: jsonBytes(signedRuntime)}, {name: prefix + 'release.json', bytes: jsonBytes(release)},
    {name: prefix + 'pack.json', bytes: jsonBytes(signedPack)});
  // Refuse even identical existing metadata. This execution creates one immutable candidate set.
  for (const output of outputs) await assert.rejects(fs.lstat(path.join(privateRoot, output.name)), {code: 'ENOENT'}, 'Existing candidate output retained: ' + output.name);
  for (const output of outputs) {
    await core.noLinks(privateRoot);
    assert.ok((await fs.lstat(privateRoot)).isDirectory(), 'Candidate root changed');
    const temp = path.join(privateRoot, '.' + output.name + '.' + randomUUID() + '.tmp');
    const destination = path.join(privateRoot, output.name);
    await fs.writeFile(temp, output.bytes, {flag: 'wx'});
    try {
      const handle = await fs.open(temp, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      // A same-volume link publishes atomically and refuses an existing destination.
      // Remove the transient name before the next output so final payloads have one link.
      await fs.link(temp, destination);
    } finally { await fs.unlink(temp); }
    assert.equal((await fs.stat(destination)).nlink, 1);
  }
  console.log(JSON.stringify({...summary, signed: true, packVersion: version, manifestHash: checked.manifestHash,
    newClientSha256: args[2], expiresAt, filesWritten: outputs.length, assetBytes: [...payloads.values()].reduce((sum, payload) => sum + payload.bytes.length, 0)}));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Main Play candidate preparation failed');
  process.exitCode = 1;
});
