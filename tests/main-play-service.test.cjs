const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const { transformSync } = require('esbuild');

test('Launcher restart exposes offline main Play restore and passes the actual Steam stamp', async () => {
  const filename = require.resolve('../src/main/runtime/service.ts');
  const source = fs.readFileSync(filename, 'utf8');
  const code = transformSync(source, { loader: 'ts', format: 'cjs', target: 'node22' }).code;
  const preimage = { path: 'Data/Platform/Plugins/skymp5-client.js', sourceRoot: 'sky', relativeSource: 'retained/client.js' };
  const stamp = 'c'.repeat(64);
  const guard = () => false;
  const grant = {};
  let recoveryOpened = 0;
  let restored = false;
  const stubs = {
    './main-play': { mainPlayPreimage: () => preimage, openMainPlay: () => { throw Error('Expired signed metadata must not block offline restore'); } },
    './transaction': { RuntimeTransaction: { async forRecovery(actual, verifyProcess, options) {
      assert.equal(actual, grant);
      assert.equal(verifyProcess, guard);
      assert.equal(options.steamStamp, stamp);
      assert.equal(options.mainPlayPreimage, preimage);
      recoveryOpened++;
      return {
        historyMainPlay: async () => ({ canRestore: true, recoveryRequired: true }),
        restoreMainPlay: async () => { restored = true; },
      };
    } } },
  };
  const moduleCopy = { exports: {} };
  const context = { module: moduleCopy, require: id => stubs[id] ?? (id.startsWith('node:') ? require(id) : {}), AbortController, structuredClone };
  vm.runInNewContext(code, context, { filename });
  const service = new moduleCopy.exports.RuntimePreparation('storage', 'bundled', 'profile', {});
  service.context = async () => ({ grant, guard, steamStamp: stamp });
  await service.refreshMainPlayRecovery('game', 'config');
  assert.equal(service.snapshot().canRestore, true);
  assert.equal(service.snapshot().phase, 'blocked');
  await service.restore('game', 'config');
  assert.equal(recoveryOpened, 2);
  assert.equal(restored, true);
  assert.equal(service.snapshot().canRestore, false);
});

test('verifyFull forces full-byte verification, reports progress, and flushes hash cache', async () => {
  const filename = require.resolve('../src/main/runtime/service.ts');
  const source = fs.readFileSync(filename, 'utf8');
  const code = transformSync(source, { loader: 'ts', format: 'cjs', target: 'node22' }).code;
  const preimage = { path: 'Data/Platform/Plugins/skymp5-client.js', sourceRoot: 'sky', relativeSource: 'retained/client.js' };
  const stamp = 'd'.repeat(64);
  const guard = () => false;
  const grant = {};
  let openedOptions = null;
  let flushed = 0;
  let applied = 0;
  const seenStates = [];
  const stubs = {
    '../files': { safeFile: async (root, rel) => `${root}/${rel}` },
    '../windows': { fileVersion: async () => '1.6.1170.0' },
    './main-play': {
      mainPlayPreimage: () => preimage,
      openMainPlay: async () => ({
        candidate: {
          runtime: { trusted: true, runtimeVersion: '1.6.1170.0', releaseVersion: '1.0.15', expiresAt: '2026-12-12T00:00:00.000Z', keyId: 'k1', files: [], managedFiles: [], creations: [], configuration: { pluginsBase64: '', loadorderBase64: '' } },
          bundle: { manifest: { packVersion: '1.0.15' }, manifestHash: 'a'.repeat(64) },
        },
        legacyDigest: 'b'.repeat(64),
        readPayload: async () => undefined,
      }),
    },
    './transaction': {
      RuntimeTransaction: {
        async forRecovery() {
          return { historyMainPlay: async () => ({ canRestore: true, recoveryRequired: false }) };
        },
        async open(actual, policy, verifyProcess, options) {
          assert.equal(actual, grant);
          assert.equal(verifyProcess, guard);
          openedOptions = options;
          return {
            inspectMainPlay: async () => {
              options.onProgress?.({ current: 5, total: 10, cached: 0, hashed: 5, fullVerify: true });
              return { changedFiles: 0, backupBytes: 0, downloadBytes: 0, restoreAvailable: true, recoveryRequired: false, isolation: { quarantine: [], writes: [] } };
            },
            applyMainPlay: async () => { applied++; },
            flushHashCache: async () => { flushed++; },
          };
        },
      },
      hashWithObservations: async () => { throw Error('unexpected'); },
    },
  };
  const moduleCopy = { exports: {} };
  const context = { module: moduleCopy, require: id => stubs[id] ?? (id.startsWith('node:') ? require(id) : {}), AbortController, structuredClone };
  vm.runInNewContext(code, context, { filename });
  const service = new moduleCopy.exports.RuntimePreparation('storage', 'bundled', 'profile', {});
  service.context = async () => ({ grant, guard, steamStamp: stamp });
  service.subscribe(s => seenStates.push(structuredClone(s)));
  await service.verifyFull('game', 'config');
  const snap = service.snapshot();
  assert.equal(openedOptions.forceVerify, true);
  assert.equal(openedOptions.persistHashCache, true);
  assert.equal(flushed, 1);
  assert.equal(applied, 0);
  assert.equal(snap.phase, 'ready');
  assert.equal(snap.progress, undefined);
  assert.ok(seenStates.some(s => s.progress && s.progress.fullVerify === true && s.progress.current === 5 && s.progress.total === 10));
});
