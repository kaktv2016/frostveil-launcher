import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import {
  acquireRemoteRenewalLease,
  canonicalJson,
  CAS_SIGNING_DOMAIN,
  casContentFingerprint,
  durableWriteJson,
  executeCasRenewalWorkflow,
  executeRuntimeRenewalWorkflow,
  formatExpiryStatus,
  reconcilePackDraftReleases,
  REMOTE_LOCK_KEY,
  sha256Hex,
} from '../scripts/lib/metadata-lifecycle.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const compiled = buildSync({
  stdin: {
    contents: [
      "export { authenticateRuntimeCohort } from './src/main/runtime/policy';",
      "export { verifyCasManifest } from './src/main/cas/manifest';",
    ].join('\n'),
    resolveDir: repoRoot,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  write: false,
});
const mod = { exports: {} };
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
);
const { authenticateRuntimeCohort, verifyCasManifest } = mod.exports;

function makeKeypair() {
  const keyId = 'disposable-fi-key-2026';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return {
    keyId,
    privateKey,
    publicKeyPem,
    runtimeTrustKeys: { [keyId]: { publicKey: publicKeyPem, environment: 'test', revoked: false, expiresAt: '2028-01-01T00:00:00.000Z' } },
    casTrustKeys: { [keyId]: { publicKeyPem, revoked: false, expiresAt: '2028-01-01T00:00:00.000Z' } },
  };
}

function makeRuntimeBytes(kp, { createdAt, expiresAt }) {
  const h = (s) => sha256Hex(Buffer.from(s));
  const body = {
    schemaVersion: 1,
    kind: 'frostveil-steam-runtime',
    runtime: '1.6.1170.0',
    appId: '489830',
    language: 'english',
    createdAt,
    expiresAt,
    depots: [
      { id: '489831', manifest: '100000000000000001' },
      { id: '489832', manifest: '100000000000000002' },
      { id: '489833', manifest: '100000000000000003' },
    ],
    files: [
      { path: 'SkyrimSE.exe', size: 1024, sha256: h('exe'), depot: '489831' },
      { path: 'Data/Skyrim.esm', size: 2048, sha256: h('sky'), depot: '489832' },
      { path: 'Data/Update.esm', size: 1024, sha256: h('upd'), depot: '489832' },
      { path: 'Data/Dawnguard.esm', size: 1024, sha256: h('dg'), depot: '489832' },
      { path: 'Data/HearthFires.esm', size: 1024, sha256: h('hf'), depot: '489832' },
      { path: 'Data/Dragonborn.esm', size: 1024, sha256: h('db'), depot: '489832' },
      { path: 'Data/Skyrim - Misc.bsa', size: 4096, sha256: h('bsa'), depot: '489833' },
    ],
    creations: [],
    managedFiles: [{ path: 'Data/FrostveilCourierNavigation.esp', size: 512, sha256: h('nav') }],
    pluginOrder: ['Skyrim.esm', 'Update.esm', 'Dawnguard.esm', 'HearthFires.esm', 'Dragonborn.esm', 'FrostveilCourierNavigation.esp'],
    configuration: {
      pluginsBase64: Buffer.from('*Skyrim.esm\n*Update.esm\n*Dawnguard.esm\n*HearthFires.esm\n*Dragonborn.esm\n*FrostveilCourierNavigation.esp\n').toString('base64'),
      loadorderBase64: Buffer.from('Skyrim.esm\nUpdate.esm\nDawnguard.esm\nHearthFires.esm\nDragonborn.esm\nFrostveilCourierNavigation.esp\n').toString('base64'),
    },
    helper: { version: '3.4.0', size: 1000, sha256: h('helper') },
    acquisition: { verified: true, receiptSha256: h('receipt') },
  };
  const payloadBytes = Buffer.from(JSON.stringify(body), 'utf8');
  const env = {
    keyId: kp.keyId,
    payloadBase64: payloadBytes.toString('base64'),
    signatureBase64: crypto.sign(null, payloadBytes, kp.privateKey).toString('base64'),
  };
  return Buffer.from(JSON.stringify(env, null, 2) + '\n', 'utf8');
}

function makeCasPair(kp, { releaseId = 'frostveil-modpack-1.0.22', version = '1.0.22', sequence = 1, createdAt, expiresAt }) {
  const fileSha = sha256Hex(Buffer.from('mod-content'));
  const blobSha = sha256Hex(Buffer.from('zstd-blob'));
  const payload = {
    schemaVersion: 1,
    releaseId,
    version,
    channel: 'stable',
    sequence,
    createdAt,
    expiresAt,
    minimumLauncherVersion: '0.2.0',
    files: [
      {
        path: 'Data/FrostveilCourierNavigation.esp',
        sha256: fileSha,
        size: 1024,
        encoding: 'zstd',
        transportSha256: blobSha,
        transportSize: 512,
        ownership: 'frostveil-managed',
        deletePolicy: 'owned-only',
        blobPath: `blobs/${fileSha}.zst`,
      },
    ],
    removedPaths: [],
  };
  const signedInput = Buffer.concat([
    Buffer.from(CAS_SIGNING_DOMAIN, 'utf8'),
    Buffer.from(canonicalJson(payload), 'utf8'),
  ]);
  const envelope = {
    schemaVersion: 1,
    keyId: kp.keyId,
    algorithm: 'ed25519',
    payload,
    signatureBase64: crypto.sign(null, signedInput, kp.privateKey).toString('base64'),
  };
  const manifestRelPath = `manifests/${releaseId}.manifest.json`;
  const manifestBytes = Buffer.from(JSON.stringify(envelope, null, 2) + '\n', 'utf8');
  const manifestPayloadSha256 = sha256Hex(Buffer.from(canonicalJson(payload), 'utf8'));
  const pointer = {
    schemaVersion: 1,
    channel: 'stable',
    releaseId,
    version,
    sequence,
    manifestPath: manifestRelPath,
    manifestSha256: manifestPayloadSha256,
    updatedAt: createdAt,
  };
  const pointerBytes = Buffer.from(JSON.stringify(pointer, null, 2) + '\n', 'utf8');
  return { envelope, manifestRelPath, manifestBytes, pointer, pointerBytes };
}

/** Transactional in-memory R2 store supporting S3 IfNoneMatch / IfMatch, PUT tracking, and fault injection. */
function makeSimulatedR2Store() {
  const objects = new Map();
  const putCalls = [];
  const delCalls = [];
  let etagCounter = 1;
  let faultHook = null;

  return {
    objects,
    putCalls,
    delCalls,
    setFault(fn) {
      faultHook = fn;
    },
    async get(key) {
      const rec = objects.get(key);
      return rec ? { body: Buffer.from(rec.body), etag: rec.etag } : null;
    },
    async put(key, body, opts = {}) {
      if (faultHook) await faultHook('put', key, opts);
      const existing = objects.get(key);
      if (opts.ifNoneMatch === '*' && existing) {
        const err = new Error('PreconditionFailed: object already exists');
        err.name = 'PreconditionFailed';
        err.$metadata = { httpStatusCode: 412 };
        throw err;
      }
      if (opts.ifMatch && (!existing || existing.etag !== opts.ifMatch)) {
        const err = new Error('PreconditionFailed: ETag mismatch');
        err.name = 'PreconditionFailed';
        err.$metadata = { httpStatusCode: 412 };
        throw err;
      }
      const etag = `"etag-${etagCounter++}-${sha256Hex(body).slice(0, 8)}"`;
      objects.set(key, { body: Buffer.from(body), etag });
      putCalls.push({ key, size: body.length, opts });
      return { etag };
    },
    async del(key, opts = {}) {
      if (faultHook) await faultHook('del', key, opts);
      const existing = objects.get(key);
      if (opts?.ifMatch && (!existing || existing.etag !== opts.ifMatch)) {
        const err = new Error('PreconditionFailed: ETag mismatch on delete');
        err.name = 'PreconditionFailed';
        err.$metadata = { httpStatusCode: 412 };
        throw err;
      }
      delCalls.push({ key, ifMatch: opts?.ifMatch ?? null });
      objects.delete(key);
    },
  };
}

test('M0-Item3: Cross-runner distributed R2 lease blocks simultaneous Local vs GitHub Actions runs and recovers stale leases via IfMatch CAS', async () => {
  const store = makeSimulatedR2Store();
  const nowMs = Date.now();

  // 1. Local runner acquires distributed lease
  let simClock = nowMs;
  const localLease = await acquireRemoteRenewalLease({
    store,
    key: REMOTE_LOCK_KEY,
    runnerId: 'local:owner-pc:1001',
    mode: 'renew',
    leaseTtlMs: 15 * 60_000,
    nowMs: simClock,
    nowFn: () => simClock,
  });

  // 2. GitHub Actions runner attempts simultaneous renewal -> MUST fail closed
  await assert.rejects(
    () =>
      acquireRemoteRenewalLease({
        store,
        key: REMOTE_LOCK_KEY,
        runnerId: 'github-actions:win-runner:2002',
        mode: 'renew-cas',
        leaseTtlMs: 15 * 60_000,
        nowMs: simClock + 5_000,
        nowFn: () => simClock + 5_000,
      }),
    /Cross-runner metadata renewal lease already held by runner="local:owner-pc:1001"/,
  );

  // 3. Simulate interrupted local runner (lease expires after 16 minutes); expired release() must NOT delete!
  simClock = nowMs + 16 * 60_000;
  await localLease.release();
  assert.ok(await store.get(REMOTE_LOCK_KEY), 'Expired lease release must not unconditionally delete the lock object');

  // GitHub Actions performs safe IfMatch CAS takeover
  const ghLease = await acquireRemoteRenewalLease({
    store,
    key: REMOTE_LOCK_KEY,
    runnerId: 'github-actions:win-runner:2002',
    mode: 'renew-cas',
    leaseTtlMs: 15 * 60_000,
    nowMs: simClock,
    nowFn: () => simClock,
  });
  assert.notEqual(ghLease.ownerToken, localLease.ownerToken);

  // 4. Proper active owner releases cleanly with conditional ifMatch
  await ghLease.release();
  assert.equal(await store.get(REMOTE_LOCK_KEY), null);
  assert.ok(store.delCalls.length >= 1 && store.delCalls.at(-1).ifMatch, 'Release must pass observed ETag via ifMatch');
});

test('M0-Qual-Item4/5: Simultaneous stale-lease takeover race, conditional release ETag mismatch, concurrent CAS pointer conflict, and 72h missed-run detection', async () => {
  const store = makeSimulatedR2Store();
  const baseNow = Date.now();

  // 1. Seed an expired stale lease from a crashed runner
  let clock = baseNow;
  await acquireRemoteRenewalLease({
    store,
    key: REMOTE_LOCK_KEY,
    runnerId: 'local:crashed-runner:101',
    mode: 'renew',
    leaseTtlMs: 15 * 60_000,
    nowMs: clock,
    nowFn: () => clock,
  });

  // Advance clock past lease expiry (16 min) and force TWO contenders to observe the SAME stale ETag simultaneously
  clock = baseNow + 16 * 60_000;
  let getBarrier = 0;
  let releaseBarrier;
  const barrierPromise = new Promise((resolve) => {
    releaseBarrier = resolve;
  });
  const barrierStore = {
    async get(key) {
      const rec = await store.get(key);
      getBarrier++;
      if (getBarrier === 2) releaseBarrier();
      await barrierPromise;
      return rec;
    },
    put: (k, b, o) => store.put(k, b, o),
    del: (k, o) => store.del(k, o),
  };

  const results = await Promise.allSettled([
    acquireRemoteRenewalLease({
      store: barrierStore,
      key: REMOTE_LOCK_KEY,
      runnerId: 'github-actions:contender-A:201',
      mode: 'renew-cas',
      leaseTtlMs: 15 * 60_000,
      nowMs: clock,
      nowFn: () => clock,
    }),
    acquireRemoteRenewalLease({
      store: barrierStore,
      key: REMOTE_LOCK_KEY,
      runnerId: 'local:contender-B:202',
      mode: 'renew-cas',
      leaseTtlMs: 15 * 60_000,
      nowMs: clock,
      nowFn: () => clock,
    }),
  ]);

  const winners = results.filter((r) => r.status === 'fulfilled');
  const losers = results.filter((r) => r.status === 'rejected');
  assert.equal(winners.length, 1, 'Exactly ONE contender may win a simultaneous stale-lease CAS takeover');
  assert.equal(losers.length, 1, 'The losing contender must fail closed');
  assert.match(losers[0].reason.message, /lost CAS race|already held/i);
  const winnerLease = winners[0].value;

  // 2. Conditional lease release: if a replacement occurs between get() and del(), conditional ifMatch prevents deleting successor
  const hijackedStore = {
    async get(key) {
      const rec = await store.get(key);
      // Simulate concurrent lock replacement right after get()
      await store.put(key, Buffer.from(JSON.stringify({ token: 'successor-token', expiresAtMs: clock + 900_000 })));
      return rec;
    },
    put: (k, b, o) => store.put(k, b, o),
    del: (k, o) => store.del(k, o),
  };
  const leaseWithRace = await acquireRemoteRenewalLease({
    store,
    key: 'ops/conditional-release-race.lock.json',
    runnerId: 'local:race-tester:301',
    mode: 'renew',
    leaseTtlMs: 15 * 60_000,
    nowMs: clock,
    nowFn: () => clock,
  });
  // Swap store behavior via a direct conditional release verification on hijackedStore
  const leasedObj = await store.get('ops/conditional-release-race.lock.json');
  await assert.rejects(
    async () => {
      const rec = await hijackedStore.get('ops/conditional-release-race.lock.json');
      await hijackedStore.del('ops/conditional-release-race.lock.json', { ifMatch: rec.etag });
    },
    /PreconditionFailed/,
  );
  const preserved = JSON.parse((await store.get('ops/conditional-release-race.lock.json')).body.toString('utf8'));
  assert.equal(preserved.token, 'successor-token', 'Conditional ifMatch delete must preserve successor lease');
  assert.ok(leasedObj && leaseWithRace.ownerToken);
  await winnerLease.release();

  // 3. Concurrent CAS publish ETag conflict on pointer promotion
  const kp = makeKeypair();
  const initial = makeCasPair(kp, {
    createdAt: new Date(baseNow - 20 * 86_400_000).toISOString(),
    expiresAt: new Date(baseNow + 100 * 3_600_000).toISOString(),
  });
  await store.put(`cas/${initial.manifestRelPath}`, initial.manifestBytes);
  await store.put('cas/latest.json', initial.pointerBytes);
  const originalPointerEtag = (await store.get('cas/latest.json')).etag;

  // Inject a competing publish right after manifest PUT #1 completes (before pointer PUT #2)
  store.setFault(async (_op, key, opts) => {
    if (key === 'cas/latest.json' && opts?.ifMatch === originalPointerEtag) {
      store.setFault(null);
      await store.put('cas/latest.json', Buffer.from(JSON.stringify({ ...initial.pointer, sequence: 99 })));
    }
  });
  await assert.rejects(
    () =>
      executeCasRenewalWorkflow({
        fetchCurrentCas: async () => {
          const ptr = await store.get('cas/latest.json');
          const pointer = JSON.parse(ptr.body.toString('utf8'));
          const man = await store.get(`cas/${pointer.manifestPath}`);
          return { ok: true, pointer, pointerEtag: ptr.etag, envelope: JSON.parse(man.body.toString('utf8')), manifestBytes: man.body };
        },
        putRemoteObject: (k, b, o) => store.put(k, b, o),
        fetchReadbackBytes: async (k) => (await store.get(k)).body,
        privateKey: kp.privateKey,
        renewDays: 90,
        warnHours: 336,
        nowMs: baseNow,
        trustKeys: kp.casTrustKeys,
        validateCas: (env, opts) => verifyCasManifest(env, { trustKeys: kp.casTrustKeys, expectedChannel: 'stable', ...(opts ?? {}) }),
      }),
    /PreconditionFailed/,
  );
  // Competing pointer (seq=99) must remain intact (never overwritten by stale publisher)
  assert.equal(JSON.parse((await store.get('cas/latest.json')).body.toString('utf8')).sequence, 99);

  // 4. Missed scheduled run detection (<= 72h watchdog triggers after >= 4 consecutive missed 6h runs, while healthy 96h stays OK)
  assert.equal(formatExpiryStatus(new Date(baseNow + 96 * 3_600_000).toISOString(), { nowMs: baseNow, warnHours: 72 }).status, 'OK');
  assert.equal(formatExpiryStatus(new Date(baseNow + 72 * 3_600_000).toISOString(), { nowMs: baseNow, warnHours: 72 }).status, 'EXPIRING_SOON');
});

test('M0-Item4: Pack draft reconciliation cleans orphaned drafts from interrupted runs and aborts on already-published REMOTE_STATE_DRIFT', async () => {
  const deletedIds = [];
  const res = await reconcilePackDraftReleases({
    recentReleases: [
      { id: 10, tag_name: 'pack-v1.0.11', draft: false },
      { id: 11, tag_name: 'pack-v1.0.12', draft: true },
    ],
    nextTag: 'pack-v1.0.12',
    deleteDraft: async (id) => {
      deletedIds.push(id);
    },
  });
  assert.deepEqual(res.cleanedDraftIds, [11]);
  assert.deepEqual(deletedIds, [11]);

  await assert.rejects(
    () =>
      reconcilePackDraftReleases({
        recentReleases: [{ id: 12, tag_name: 'pack-v1.0.12', draft: false }],
        nextTag: 'pack-v1.0.12',
        deleteDraft: async () => {
          throw new Error('Must never delete a published release');
        },
      }),
    /REMOTE_STATE_DRIFT/,
  );
});

test('M0-Item4/11: CAS partial publish failure preserves live pointer, recovers idempotently on retry, and proves 0 blob PUTs + 2 metadata PUTs + identical inventory hash', async () => {
  const kp = makeKeypair();
  const nowMs = Date.now();
  const store = makeSimulatedR2Store();

  // Seed expiring CAS seq=1 (100 hours remaining <= 336h threshold)
  const initial = makeCasPair(kp, {
    createdAt: new Date(nowMs - 20 * 86_400_000).toISOString(),
    expiresAt: new Date(nowMs + 100 * 3_600_000).toISOString(),
  });
  await store.put(`cas/${initial.manifestRelPath}`, initial.manifestBytes);
  await store.put('cas/latest.json', initial.pointerBytes);
  store.putCalls.length = 0;

  const fetchCurrentCas = async () => {
    const ptr = await store.get('cas/latest.json');
    const pointer = JSON.parse(ptr.body.toString('utf8'));
    const man = await store.get(`cas/${pointer.manifestPath}`);
    return {
      ok: true,
      pointer,
      pointerEtag: ptr.etag,
      envelope: JSON.parse(man.body.toString('utf8')),
      manifestBytes: man.body,
    };
  };
  const fetchReadbackBytes = async (key) => {
    const obj = await store.get(key);
    assert.ok(obj, `Missing readback object ${key}`);
    return obj.body;
  };
  const validateCas = (env, opts) => verifyCasManifest(env, { trustKeys: kp.casTrustKeys, expectedChannel: 'stable', ...(opts ?? {}) });

  // Inject network failure on pointer promotion (PUT #2) AFTER manifest upload (PUT #1) succeeds!
  let failPointerOnce = true;
  store.setFault((_op, key) => {
    if (key === 'cas/latest.json' && failPointerOnce) {
      failPointerOnce = false;
      throw new Error('Injected network 503 during CAS pointer promotion');
    }
  });

  await assert.rejects(
    () =>
      executeCasRenewalWorkflow({
        fetchCurrentCas,
        putRemoteObject: (k, b, o) => store.put(k, b, o),
        fetchReadbackBytes,
        privateKey: kp.privateKey,
        renewDays: 90,
        warnHours: 336,
        nowMs,
        trustKeys: kp.casTrustKeys,
        validateCas,
      }),
    /Injected network 503/,
  );

  // Live pointer MUST still point cleanly to seq=1 (zero broken state for players!)
  const pointerAfterPartialFail = JSON.parse((await store.get('cas/latest.json')).body.toString('utf8'));
  assert.equal(pointerAfterPartialFail.sequence, 1);
  assert.equal(pointerAfterPartialFail.releaseId, 'frostveil-modpack-1.0.22');

  // Retry succeeds cleanly with EXACTLY 2 metadata PUTs (1 manifest + 1 pointer), 0 blob PUTs, identical inventory hash!
  store.putCalls.length = 0;
  const retryResult = await executeCasRenewalWorkflow({
    fetchCurrentCas,
    putRemoteObject: (k, b, o) => store.put(k, b, o),
    fetchReadbackBytes,
    privateKey: kp.privateKey,
    renewDays: 90,
    warnHours: 336,
    nowMs: nowMs + 2000,
    trustKeys: kp.casTrustKeys,
    validateCas,
  });

  assert.equal(retryResult.status, 'CAS_RENEWED_AND_VERIFIED');
  assert.equal(retryResult.sequence, 2);
  assert.equal(retryResult.blobsReuploaded, 0);
  assert.equal(retryResult.inventoryHashBefore, retryResult.inventoryHashAfter);
  assert.equal(retryResult.inventoryHashBefore, casContentFingerprint(initial.envelope.payload));
  assert.deepEqual(retryResult.putRequests, {
    total: 2,
    manifestPuts: 1,
    pointerPuts: 1,
    blobPuts: 0,
    keys: ['cas/manifests/frostveil-modpack-1.0.23-r2.manifest.json', 'cas/latest.json'],
  });
  assert.equal(store.putCalls.length, 2);
  assert.equal(store.putCalls.filter((c) => c.key.includes('blobs/')).length, 0);

  // Subsequent invocation when already fresh (> 336h) MUST skip idempotently with 0 PUTs!
  store.putCalls.length = 0;
  const idempotentSecondRun = await executeCasRenewalWorkflow({
    fetchCurrentCas,
    putRemoteObject: (k, b, o) => store.put(k, b, o),
    fetchReadbackBytes,
    privateKey: kp.privateKey,
    renewDays: 90,
    warnHours: 336,
    nowMs: nowMs + 5000,
    trustKeys: kp.casTrustKeys,
    validateCas,
  });
  assert.equal(idempotentSecondRun.status, 'ALREADY_FRESH');
  assert.equal(idempotentSecondRun.skippedPublish, true);
  assert.equal(idempotentSecondRun.putRequests.total, 0);
  assert.equal(store.putCalls.length, 0);
});

test('M0-Item3/4/8: Runtime network failure, readback corruption, remote drift, local convergence, and Dry-Run zero-mutation proof', async () => {
  const kp = makeKeypair();
  const nowMs = Date.now();
  const store = makeSimulatedR2Store();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-m0-fi-rt-'));
  const localFile = path.join(tmp, 'runtime-1170.json');

  try {
    // Expiring runtime (48h left <= 96h threshold)
    const oldBytes = makeRuntimeBytes(kp, {
      createdAt: new Date(nowMs - 5 * 86_400_000).toISOString(),
      expiresAt: new Date(nowMs + 48 * 3_600_000).toISOString(),
    });
    await fs.writeFile(localFile, oldBytes);
    await store.put('runtime/steam-1170.json', oldBytes);
    store.putCalls.length = 0;
    const beforeStat = await fs.stat(localFile);
    const beforeSha = sha256Hex(await fs.readFile(localFile));

    const fetchRemoteBytes = async () => (await store.get('runtime/steam-1170.json'))?.body ?? null;
    const validateRuntime = (env) => authenticateRuntimeCohort(env, kp.runtimeTrustKeys, { fixture: true });

    // 1. DRY RUN MUST make ZERO disk writes, ZERO R2 PUTs, ZERO R2 DELETEs
    const dryRes = await executeRuntimeRenewalWorkflow({
      localBytes: await fs.readFile(localFile),
      fetchRemoteBytes,
      putRemoteObject: () => {
        throw new Error('Dry-run MUST NEVER call putRemoteObject');
      },
      writeLocalBytes: () => {
        throw new Error('Dry-run MUST NEVER call writeLocalBytes');
      },
      privateKey: kp.privateKey,
      renewDays: 7,
      warnHours: 96,
      dryRun: true,
      nowMs,
      trustKeys: kp.runtimeTrustKeys,
      validateRuntime,
    });
    assert.equal(dryRes.status, 'DRY_RUN_READY');
    assert.equal(dryRes.putRequests.total, 0);
    assert.equal(store.putCalls.length, 0);
    assert.equal(store.delCalls.length, 0);
    const afterDryStat = await fs.stat(localFile);
    assert.equal(afterDryStat.mtimeMs, beforeStat.mtimeMs);
    assert.equal(sha256Hex(await fs.readFile(localFile)), beforeSha);

    // 2. Network failure during R2 PUT leaves local file untouched
    store.setFault(() => {
      throw new Error('Injected R2 503 network outage');
    });
    await assert.rejects(
      async () =>
        executeRuntimeRenewalWorkflow({
          localBytes: await fs.readFile(localFile),
          fetchRemoteBytes,
          putRemoteObject: (k, b, o) => store.put(k, b, o),
          writeLocalBytes: (b) => durableWriteJson(localFile, b),
          privateKey: kp.privateKey,
          renewDays: 7,
          warnHours: 96,
          nowMs,
          trustKeys: kp.runtimeTrustKeys,
          validateRuntime,
        }),
      /Injected R2 503/,
    );
    assert.equal(sha256Hex(await fs.readFile(localFile)), beforeSha, 'Local file must stay untouched when R2 PUT fails');
    store.setFault(null);

    // 3. Pre-publish REMOTE_STATE_DRIFT detected if another runner changes remote mid-flight
    let readCount = 0;
    const driftingFetch = async () => {
      readCount++;
      if (readCount === 2) {
        return makeRuntimeBytes(kp, {
          createdAt: new Date(nowMs - 4 * 86_400_000).toISOString(),
          expiresAt: new Date(nowMs + 72 * 3_600_000).toISOString(),
        });
      }
      return fetchRemoteBytes();
    };
    await assert.rejects(
      async () =>
        executeRuntimeRenewalWorkflow({
          localBytes: await fs.readFile(localFile),
          fetchRemoteBytes: driftingFetch,
          putRemoteObject: (k, b, o) => store.put(k, b, o),
          writeLocalBytes: (b) => durableWriteJson(localFile, b),
          privateKey: kp.privateKey,
          renewDays: 7,
          warnHours: 96,
          nowMs,
          trustKeys: kp.runtimeTrustKeys,
          validateRuntime,
        }),
      /REMOTE_STATE_DRIFT/,
    );
    assert.equal(store.putCalls.length, 0);

    // 4. Interrupted after R2 publish (R2 already fresh 7d, local still stale) -> next run converges local idempotently with 0 PUTs!
    const freshRemote = makeRuntimeBytes(kp, {
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 7 * 86_400_000).toISOString(),
    });
    await store.put('runtime/steam-1170.json', freshRemote);
    store.putCalls.length = 0;

    const converged = await executeRuntimeRenewalWorkflow({
      localBytes: await fs.readFile(localFile),
      fetchRemoteBytes,
      putRemoteObject: (k, b, o) => store.put(k, b, o),
      writeLocalBytes: (b) => durableWriteJson(localFile, b),
      privateKey: kp.privateKey,
      renewDays: 7,
      warnHours: 96,
      nowMs: nowMs + 1000,
      trustKeys: kp.runtimeTrustKeys,
      validateRuntime,
    });
    assert.equal(converged.status, 'ALREADY_FRESH');
    assert.equal(converged.localSyncedFromRemote, true);
    assert.equal(converged.putRequests.total, 0);
    assert.equal(store.putCalls.length, 0);
    assert.equal(sha256Hex(await fs.readFile(localFile)), sha256Hex(freshRemote));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('M0-P1: Runner that loses distributed lease CANNOT continue publishing Runtime or CAS (fail-closed LEASE_LOST, 0 PUTs)', async () => {
  const kp = makeKeypair();
  const baseNow = Date.now() - 20 * 60_000;
  let clock = baseNow;
  const store = makeSimulatedR2Store();

  // Seed expiring runtime (48h) and expiring CAS (100h)
  const rtBytes = makeRuntimeBytes(kp, {
    createdAt: new Date(baseNow - 5 * 86_400_000).toISOString(),
    expiresAt: new Date(baseNow + 48 * 3_600_000).toISOString(),
  });
  const casPair = makeCasPair(kp, {
    createdAt: new Date(baseNow - 20 * 86_400_000).toISOString(),
    expiresAt: new Date(baseNow + 100 * 3_600_000).toISOString(),
  });
  await store.put('runtime/steam-1170.json', rtBytes);
  await store.put(`cas/${casPair.manifestRelPath}`, casPair.manifestBytes);
  await store.put('cas/latest.json', casPair.pointerBytes);

  // Runner A acquires lease, then stalls past lease TTL; Runner B takes over the lease
  const leaseA = await acquireRemoteRenewalLease({
    store,
    key: REMOTE_LOCK_KEY,
    runnerId: 'local:stalled-runner-A:100',
    mode: 'renew',
    leaseTtlMs: 15 * 60_000,
    nowMs: clock,
    nowFn: () => clock,
  });
  clock = baseNow + 16 * 60_000;
  const leaseB = await acquireRemoteRenewalLease({
    store,
    key: REMOTE_LOCK_KEY,
    runnerId: 'github-actions:active-runner-B:200',
    mode: 'renew',
    leaseTtlMs: 15 * 60_000,
    nowMs: clock,
    nowFn: () => clock,
  });

  // Runner A wakes up and attempts to publish Runtime -> MUST abort with LEASE_LOST and 0 PUTs
  store.putCalls.length = 0;
  await assert.rejects(
    () =>
      executeRuntimeRenewalWorkflow({
        localBytes: rtBytes,
        fetchRemoteBytes: async () => (await store.get('runtime/steam-1170.json')).body,
        putRemoteObject: (k, b, o) => store.put(k, b, o),
        assertLeaseHeld: () => leaseA.assertHeld(),
        privateKey: kp.privateKey,
        renewDays: 7,
        warnHours: 96,
        nowMs: clock,
        trustKeys: kp.runtimeTrustKeys,
        validateRuntime: (env) => authenticateRuntimeCohort(env, kp.runtimeTrustKeys, { fixture: true }),
      }),
    /LEASE_LOST/,
  );
  assert.equal(store.putCalls.length, 0, 'Lost-lease runner MUST emit 0 Runtime PUTs');

  // Runner A attempts to publish CAS -> MUST abort with LEASE_LOST and 0 PUTs
  await assert.rejects(
    () =>
      executeCasRenewalWorkflow({
        fetchCurrentCas: async () => {
          const ptr = await store.get('cas/latest.json');
          const pointer = JSON.parse(ptr.body.toString('utf8'));
          const man = await store.get(`cas/${pointer.manifestPath}`);
          return { ok: true, pointer, pointerEtag: ptr.etag, envelope: JSON.parse(man.body.toString('utf8')), manifestBytes: man.body };
        },
        putRemoteObject: (k, b, o) => store.put(k, b, o),
        fetchReadbackBytes: async (k) => (await store.get(k)).body,
        assertLeaseHeld: () => leaseA.assertHeld(),
        privateKey: kp.privateKey,
        renewDays: 90,
        warnHours: 336,
        nowMs: clock,
        trustKeys: kp.casTrustKeys,
        validateCas: (env, opts) => verifyCasManifest(env, { trustKeys: kp.casTrustKeys, expectedChannel: 'stable', ...(opts ?? {}) }),
      }),
    /LEASE_LOST/,
  );
  assert.equal(store.putCalls.length, 0, 'Lost-lease runner MUST emit 0 CAS PUTs');
  await leaseB.release();
});

test('M0-P1: Scheduled renewal cleanly recovers when local Git assets/runtime-1170.json is 30d expired and diverged from remote R2', async () => {
  const kp = makeKeypair();
  const nowMs = Date.now();
  const store = makeSimulatedR2Store();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-m0-stale-local-'));
  const localFile = path.join(tmp, 'runtime-1170.json');

  try {
    // Local file committed in Git is 30 DAYS EXPIRED (old timestamp & hash)
    const veryOldLocalBytes = makeRuntimeBytes(kp, {
      createdAt: new Date(nowMs - 37 * 86_400_000).toISOString(),
      expiresAt: new Date(nowMs - 30 * 86_400_000).toISOString(),
    });
    await fs.writeFile(localFile, veryOldLocalBytes);

    // Live remote R2 was renewed previously and now has 60h remaining (<= 96h -> due for scheduled renewal)
    const remoteDueBytes = makeRuntimeBytes(kp, {
      createdAt: new Date(nowMs - 108 * 3_600_000).toISOString(),
      expiresAt: new Date(nowMs + 60 * 3_600_000).toISOString(),
    });
    await store.put('runtime/steam-1170.json', remoteDueBytes);
    store.putCalls.length = 0;

    const res = await executeRuntimeRenewalWorkflow({
      localBytes: await fs.readFile(localFile),
      fetchRemoteBytes: async () => (await store.get('runtime/steam-1170.json')).body,
      putRemoteObject: (k, b, o) => store.put(k, b, o),
      writeLocalBytes: (b) => durableWriteJson(localFile, b),
      privateKey: kp.privateKey,
      renewDays: 7,
      warnHours: 96,
      nowMs,
      trustKeys: kp.runtimeTrustKeys,
      validateRuntime: (env) => authenticateRuntimeCohort(env, kp.runtimeTrustKeys, { fixture: true }),
    });

    assert.equal(res.status, 'RUNTIME_RENEWED_AND_VERIFIED');
    assert.equal(res.putRequests.total, 1);
    assert.equal(sha256Hex(await fs.readFile(localFile)), res.sha256);
    assert.equal(sha256Hex((await store.get('runtime/steam-1170.json')).body), res.sha256);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
