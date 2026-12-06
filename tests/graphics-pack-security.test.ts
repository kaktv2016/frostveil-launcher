import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import zlib from 'node:zlib';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  GraphicsPackService,
  verifySignedGraphicsManifest,
  inspectArchiveEntries,
  getSystemTarPath,
  type GraphicsManifest,
  type SignedGraphicsManifestEnvelope,
} from '../src/main/management/graphics-pack';
import { RuntimePreparation } from '../src/main/runtime/service';
import type { RuntimeCohort } from '../src/main/runtime/policy';
import { createManagedFixture } from '../src/main/installer/managed-target';
import { MetadataStore } from '../src/main/installer/metadata';

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

// Minimal deterministic CRC32 + ZIP builder for crafting security test archives
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntrySpec {
  name: string;
  data: Buffer;
  compress?: boolean;
  externalAttrs?: number;
  versionMadeBy?: number;
}

function buildZip(entries: ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? zlib.deflateRawSync(entry.data) : entry.data;
    const crc = crc32(entry.data);
    const versionMadeBy = entry.versionMadeBy ?? ((3 << 8) | 20); // Unix
    const externalAttrs = entry.externalAttrs ?? ((0o100644 << 16) >>> 0);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(versionMadeBy, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(externalAttrs, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function makeTestKeys() {
  const pair = generateKeyPairSync('ed25519');
  const trustedKeys = {
    'test-graphics-key': {
      publicKey: pair.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      environment: 'production' as const,
      revoked: false,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    },
  };
  return { pair, trustedKeys };
}

function signManifest(
  manifest: GraphicsManifest,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  keyId = 'test-graphics-key'
): SignedGraphicsManifestEnvelope {
  const payload = Buffer.from(JSON.stringify(manifest), 'utf8');
  return {
    keyId,
    payloadBase64: payload.toString('base64'),
    signatureBase64: sign(null, payload, privateKey).toString('base64'),
  };
}

function baseManifest(overrides: Partial<GraphicsManifest> = {}): GraphicsManifest {
  const now = Date.now();
  return {
    schemaVersion: 1,
    version: '2.0.0',
    sequence: 10,
    generatedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
    packageName: 'frostveil-graphics-test.zip',
    downloadUrl: 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/frostveil-graphics-test.zip',
    size: 1024,
    sha256: sha256('dummy'),
    activePlugins: ['Lux.esp'],
    masterPlugins: [],
    ...overrides,
  };
}

function startLoopbackServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind loopback server'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()));
}

test('signed graphics manifest enforces Ed25519 signature, expiry, anti-rollback ledger, and strict mode', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-signed-manifest-'));
  try {
    const { pair, trustedKeys } = makeTestKeys();
    const manifest10 = baseManifest({ version: '2.0.0', sequence: 10 });
    const env10 = signManifest(manifest10, pair.privateKey);

    // 1. Valid signed manifest accepted and persisted atomically to graphics-manifest-ledger.json
    const verified = await verifySignedGraphicsManifest(env10, { trustedKeys, ledgerDir: root });
    assert.equal(verified.version, '2.0.0');
    assert.equal(verified.sequence, 10);
    const ledger = JSON.parse(await fs.readFile(path.join(root, 'graphics-manifest-ledger.json'), 'utf8'));
    assert.equal(ledger.sequence, 10);
    assert.equal(ledger.version, '2.0.0');

    // 2. Tampered signature rejected
    const badSig = { ...env10, signatureBase64: Buffer.alloc(64, 0xaa).toString('base64') };
    await assert.rejects(
      verifySignedGraphicsManifest(badSig, { trustedKeys, ledgerDir: root }),
      /signature invalid/i
    );

    // 3. Tampered payload rejected
    const tamperedPayload = Buffer.from(JSON.stringify(baseManifest({ version: '2.0.1', sequence: 11 }))).toString('base64');
    await assert.rejects(
      verifySignedGraphicsManifest({ ...env10, payloadBase64: tamperedPayload }, { trustedKeys, ledgerDir: root }),
      /signature invalid/i
    );

    // 4. Expired manifest rejected
    const expiredEnv = signManifest(
      baseManifest({
        version: '2.1.0',
        sequence: 11,
        generatedAt: new Date(Date.now() - 7_200_000).toISOString(),
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      }),
      pair.privateKey
    );
    await assert.rejects(
      verifySignedGraphicsManifest(expiredEnv, { trustedKeys, ledgerDir: root }),
      /expired/i
    );

    // 5. Rollback sequence rejected (sequence 9 < 10)
    const rollbackEnv = signManifest(baseManifest({ version: '2.0.0', sequence: 9 }), pair.privateKey);
    await assert.rejects(
      verifySignedGraphicsManifest(rollbackEnv, { trustedKeys, ledgerDir: root }),
      /rollback/i
    );

    // 6. Same sequence with different payload rejected
    const mutatedSameSeq = signManifest(
      baseManifest({ version: '2.0.0', sequence: 10, sha256: sha256('mutated') }),
      pair.privateKey
    );
    await assert.rejects(
      verifySignedGraphicsManifest(mutatedSameSeq, { trustedKeys, ledgerDir: root }),
      /conflict/i
    );

    // 7. Monotonic upgrade (sequence 11, version 2.1.0) accepted and advances ledger
    const env11 = signManifest(
      baseManifest({ version: '2.1.0', sequence: 11, generatedAt: new Date(Date.now() - 10_000).toISOString() }),
      pair.privateKey
    );
    const verified11 = await verifySignedGraphicsManifest(env11, { trustedKeys, ledgerDir: root });
    assert.equal(verified11.sequence, 11);

    // 8. Unsigned manifest rejected in strict mode, while legacy unsigned allowed only when requireSignedManifest is false
    const unsigned = baseManifest({ version: '2.2.0', sequence: 12 });
    const strictSvc = new GraphicsPackService(path.join(root, 'strict'), {
      trustedManifestKeys: trustedKeys,
      requireSignedManifest: true,
      manifestUrl: 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/manifest.json',
      fetch: async () => new Response(JSON.stringify(unsigned), { status: 200 }),
    });
    await assert.rejects(strictSvc.fetchManifest(undefined, true), /envelope/i);

    const legacySvc = new GraphicsPackService(path.join(root, 'legacy'), {
      trustedManifestKeys: trustedKeys,
      requireSignedManifest: false,
      manifestUrl: 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/manifest.json',
      fetch: async () => new Response(JSON.stringify(unsigned), { status: 200 }),
    });
    assert.equal((await legacySvc.fetchManifest(undefined, true)).version, '2.2.0');

    // Even in legacy mode, a tampered signed envelope MUST fail with zero fallback
    const legacyTamperedSvc = new GraphicsPackService(path.join(root, 'legacy-tampered'), {
      trustedManifestKeys: trustedKeys,
      requireSignedManifest: false,
      manifestUrl: 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/manifest.json',
      fetch: async () => new Response(JSON.stringify(badSig), { status: 200 }),
    });
    await assert.rejects(legacyTamperedSvc.fetchManifest(undefined, true), /signature invalid/i);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('disk space preflight refuses download before any HTTP request is issued', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-disk-preflight-'));
  try {
    const storage = path.join(root, 'storage');
    const game = path.join(root, 'game');
    const order = path.join(root, 'order');
    await fs.mkdir(game, { recursive: true });

    const { pair, trustedKeys } = makeTestKeys();
    const manifest = baseManifest({
      size: 500 * 1024 * 1024, // 500 MB
      extractedSize: 700 * 1024 * 1024,
    });
    const signed = signManifest(manifest, pair.privateKey);

    let downloadFetches = 0;
    const svc = new GraphicsPackService(storage, {
      trustedManifestKeys: trustedKeys,
      requireSignedManifest: true,
      manifestUrl: 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/manifest.json',
      statfs: async () => ({ bavail: 1000, bsize: 4096 }), // ~4 MB free
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith('manifest.json')) {
          return new Response(JSON.stringify(signed), { status: 200 });
        }
        downloadFetches++;
        return new Response('should never be fetched', { status: 200 });
      },
    });

    await assert.rejects(
      svc.downloadAndInstall(game, order),
      /Insufficient disk space for graphics pack download and extraction/i
    );
    assert.equal(downloadFetches, 0, 'Must refuse download before starting network transfer');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('HTTP 416 recovery discards invalid partial without ingesting error body, HTTP 500/503 preserves partial, redirect limit enforced', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-http-hardening-'));
  try {
    const zipBytes = buildZip([
      { name: 'd3dx9_42.dll', data: Buffer.from('dll-content') },
      { name: 'Data/Lux.esp', data: Buffer.from('lux-content') },
      { name: 'Data/Ulvenwald.esp', data: Buffer.from('ulv-content') },
      { name: 'Data/BlendedRoads.esp', data: Buffer.from('roads-content') },
    ]);
    const zipHash = sha256(zipBytes);
    const { pair, trustedKeys } = makeTestKeys();

    let mode: 'recover-416' | 'error-503' | 'error-500' | 'redirect-loop' = 'recover-416';
    let downloadRequests = 0;
    const { server, baseUrl } = await startLoopbackServer((req, res) => {
      if (req.url === '/manifest.json') {
        const m = baseManifest({
          downloadUrl: `${baseUrl}/pack.zip`,
          size: zipBytes.length,
          sha256: zipHash,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(signManifest(m, pair.privateKey)));
        return;
      }
      if (req.url?.startsWith('/redirect/')) {
        const step = Number(req.url.slice('/redirect/'.length));
        res.writeHead(302, { Location: `${baseUrl}/redirect/${step + 1}` });
        res.end('redirecting');
        return;
      }
      if (req.url === '/pack.zip') {
        downloadRequests++;
        if (mode === 'recover-416' && req.headers.range) {
          res.writeHead(416, { 'Content-Type': 'text/plain' });
          res.end('ERROR 416 BODY MUST NEVER BE WRITTEN INTO ZIP PARTIAL');
          return;
        }
        if (mode === 'error-503') {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('SERVICE UNAVAILABLE ERROR BODY');
          return;
        }
        if (mode === 'error-500') {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('INTERNAL SERVER ERROR BODY');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': String(zipBytes.length),
          ETag: '"etag-v1"',
        });
        res.end(zipBytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    try {
      const storage = path.join(root, 'storage');
      const game = path.join(root, 'game');
      const order = path.join(root, 'order');
      const cacheDir = path.join(storage, 'r2-cache');
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.mkdir(game, { recursive: true });

      // Seed an invalid oversized partial to trigger HTTP 416
      const partFile = path.join(cacheDir, 'frostveil-graphics-test.zip.part');
      await fs.writeFile(partFile, Buffer.alloc(zipBytes.length + 128, 0x42));

      let throttledBytes = 0;
      const svc = new GraphicsPackService(storage, {
        trustedManifestKeys: trustedKeys,
        requireSignedManifest: true,
        manifestUrl: `${baseUrl}/manifest.json`,
        diskSafetyHeadroomBytes: 1024,
        throttle: (bytes) => {
          throttledBytes += bytes;
        },
      });

      const result = await svc.downloadAndInstall(game, order);
      assert.equal(result.phase, 'complete');
      assert.equal(downloadRequests, 2, 'Expected 1 Range->416 + 1 clean retry from byte 0');
      assert.equal(throttledBytes, zipBytes.length);
      assert.equal(await fs.readFile(path.join(game, 'Data', 'Lux.esp'), 'utf8'), 'lux-content');

      // Test HTTP 503 and HTTP 500 refusal WITHOUT corrupting an existing partial
      for (const errMode of ['error-503', 'error-500'] as const) {
        mode = errMode;
        const game2 = path.join(root, `game-${errMode}`);
        const storage2 = path.join(root, `storage-${errMode}`);
        await fs.mkdir(path.join(storage2, 'r2-cache'), { recursive: true });
        await fs.mkdir(game2, { recursive: true });
        const existingPartial = Buffer.from('VALID_PARTIAL_PREFIX');
        const part2 = path.join(storage2, 'r2-cache', 'frostveil-graphics-test.zip.part');
        await fs.writeFile(part2, existingPartial);

        const svc2 = new GraphicsPackService(storage2, {
          trustedManifestKeys: trustedKeys,
          requireSignedManifest: true,
          manifestUrl: `${baseUrl}/manifest.json`,
          diskSafetyHeadroomBytes: 1024,
        });
        const expectedCode = errMode === 'error-503' ? /HTTP 503/ : /HTTP 500/;
        await assert.rejects(svc2.downloadAndInstall(game2, order), expectedCode);
        // Existing partial MUST remain intact and NOT contain the error response body
        assert.deepEqual(await fs.readFile(part2), existingPartial);
      }

      // Test redirect limit (>5 redirects refused)
      mode = 'redirect-loop';
      const redirectSvc = new GraphicsPackService(path.join(root, 'storage-redir'), {
        trustedManifestKeys: trustedKeys,
        requireSignedManifest: true,
        manifestUrl: `${baseUrl}/redirect/0`,
      });
      await assert.rejects(redirectSvc.fetchManifest(undefined, true), /Too many HTTP redirects/i);
    } finally {
      await closeServer(server);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('partial resume verifies prefix hash and sends ETag If-Range, discarding tampered partials cleanly', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-resume-prefix-'));
  try {
    const zipBytes = buildZip([
      { name: 'd3dx9_42.dll', data: Buffer.from('dll-resume-test-payload-1234567890') },
      { name: 'Data/Lux.esp', data: Buffer.from('lux-resume-test-payload-1234567890') },
      { name: 'Data/Ulvenwald.esp', data: Buffer.from('ulv-resume-test-payload-1234567890') },
      { name: 'Data/BlendedRoads.esp', data: Buffer.from('roads-resume-test-payload-1234567890') },
    ]);
    const zipHash = sha256(zipBytes);
    const { pair, trustedKeys } = makeTestKeys();

    const seenHeaders: Array<{ range?: string; ifRange?: string }> = [];
    const { server, baseUrl } = await startLoopbackServer((req, res) => {
      if (req.url === '/manifest.json') {
        const m = baseManifest({
          downloadUrl: `${baseUrl}/pack.zip`,
          size: zipBytes.length,
          sha256: zipHash,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(signManifest(m, pair.privateKey)));
        return;
      }
      if (req.url === '/pack.zip') {
        const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
        const ifRange = typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined;
        seenHeaders.push({ range, ifRange });

        if (range && ifRange === '"etag-resume-1"') {
          const match = range.match(/^bytes=(\d+)-$/);
          const start = match ? Number(match[1]) : 0;
          const slice = zipBytes.subarray(start);
          res.writeHead(206, {
            'Content-Type': 'application/zip',
            'Content-Range': `bytes ${start}-${zipBytes.length - 1}/${zipBytes.length}`,
            'Content-Length': String(slice.length),
            ETag: '"etag-resume-1"',
          });
          res.end(slice);
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': String(zipBytes.length),
          ETag: '"etag-resume-1"',
        });
        res.end(zipBytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    try {
      // Case A: Valid partial + matching prefix hash + ETag resumes via HTTP 206 with If-Range
      const storageA = path.join(root, 'storage-a');
      const gameA = path.join(root, 'game-a');
      const orderA = path.join(root, 'order-a');
      const cacheA = path.join(storageA, 'r2-cache');
      await fs.mkdir(cacheA, { recursive: true });
      await fs.mkdir(gameA, { recursive: true });

      const splitAt = Math.floor(zipBytes.length / 2);
      const firstHalf = zipBytes.subarray(0, splitAt);
      const partA = path.join(cacheA, 'frostveil-graphics-test.zip.part');
      const metaA = path.join(cacheA, 'frostveil-graphics-test.zip.part.meta.json');
      await fs.writeFile(partA, firstHalf);
      await fs.writeFile(
        metaA,
        JSON.stringify({
          url: `${baseUrl}/pack.zip`,
          expectedSha256: zipHash,
          expectedSize: zipBytes.length,
          etag: '"etag-resume-1"',
          prefixSize: firstHalf.length,
          prefixSha256: sha256(firstHalf),
          bytesWritten: firstHalf.length,
        })
      );

      const svcA = new GraphicsPackService(storageA, {
        trustedManifestKeys: trustedKeys,
        requireSignedManifest: true,
        manifestUrl: `${baseUrl}/manifest.json`,
        diskSafetyHeadroomBytes: 1024,
      });
      const resA = await svcA.downloadAndInstall(gameA, orderA);
      assert.equal(resA.phase, 'complete');
      assert.equal(seenHeaders[0]?.range, `bytes=${splitAt}-`);
      assert.equal(seenHeaders[0]?.ifRange, '"etag-resume-1"');
      assert.equal(await fs.readFile(path.join(gameA, 'Data', 'Lux.esp'), 'utf8'), 'lux-resume-test-payload-1234567890');

      // Case B: Corrupted partial prefix hash is discarded BEFORE sending Range header (clean full fetch from byte 0)
      seenHeaders.length = 0;
      const storageB = path.join(root, 'storage-b');
      const gameB = path.join(root, 'game-b');
      const orderB = path.join(root, 'order-b');
      const cacheB = path.join(storageB, 'r2-cache');
      await fs.mkdir(cacheB, { recursive: true });
      await fs.mkdir(gameB, { recursive: true });

      const tamperedHalf = Buffer.from(firstHalf);
      tamperedHalf[0] = (tamperedHalf[0] ?? 0) ^ 0xff;
      await fs.writeFile(path.join(cacheB, 'frostveil-graphics-test.zip.part'), tamperedHalf);
      await fs.writeFile(
        path.join(cacheB, 'frostveil-graphics-test.zip.part.meta.json'),
        JSON.stringify({
          url: `${baseUrl}/pack.zip`,
          expectedSha256: zipHash,
          expectedSize: zipBytes.length,
          etag: '"etag-resume-1"',
          prefixSize: firstHalf.length,
          prefixSha256: sha256(firstHalf), // Original hash, does NOT match tamperedHalf!
          bytesWritten: firstHalf.length,
        })
      );

      const svcB = new GraphicsPackService(storageB, {
        trustedManifestKeys: trustedKeys,
        requireSignedManifest: true,
        manifestUrl: `${baseUrl}/manifest.json`,
        diskSafetyHeadroomBytes: 1024,
      });
      const resB = await svcB.downloadAndInstall(gameB, orderB);
      assert.equal(resB.phase, 'complete');
      assert.equal(seenHeaders[0]?.range, undefined, 'Tampered partial must be discarded before issuing Range');
      assert.equal(await fs.readFile(path.join(gameB, 'Data', 'Lux.esp'), 'utf8'), 'lux-resume-test-payload-1234567890');
    } finally {
      await closeServer(server);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('archive audit rejects zip-slip, absolute paths, symlinks, Windows case-collisions, and expansion bombs before touching game directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-archive-sec-'));
  try {
    const storage = path.join(root, 'storage');
    const game = path.join(root, 'game');
    await fs.mkdir(game, { recursive: true });

    const svc = new GraphicsPackService(storage, {
      maxExpandedBytes: 1024 * 1024, // 1 MiB ceiling for bomb test
      maxExpansionRatio: 20,
    });

    // 1. Zip-slip (../evil.txt)
    const zipSlipPath = path.join(root, 'zip-slip.zip');
    await fs.writeFile(zipSlipPath, buildZip([{ name: '../evil.txt', data: Buffer.from('pwned') }]));
    await assert.rejects((svc as any).extractToGame(zipSlipPath, game), /traversal|unsafe/i);
    assert.equal(fsSync.existsSync(path.join(root, 'evil.txt')), false);

    // 2. Absolute path
    const absPath = path.join(root, 'abs.zip');
    await fs.writeFile(absPath, buildZip([{ name: '/etc/evil.txt', data: Buffer.from('pwned') }]));
    await assert.rejects((svc as any).extractToGame(absPath, game), /absolute/i);

    // 3. Symlink entry (Unix S_IFLNK = 0o120000)
    const symPath = path.join(root, 'symlink.zip');
    await fs.writeFile(
      symPath,
      buildZip([
        {
          name: 'Data/evil-link',
          data: Buffer.from('C:\\Windows\\System32\\cmd.exe'),
          externalAttrs: (0o120777 << 16) >>> 0,
        },
      ])
    );
    await assert.rejects((svc as any).extractToGame(symPath, game), /symlink/i);

    // 4. Windows case-insensitive collision
    const collisionPath = path.join(root, 'collision.zip');
    await fs.writeFile(
      collisionPath,
      buildZip([
        { name: 'Data/Mod.esp', data: Buffer.from('first') },
        { name: 'Data/mod.esp', data: Buffer.from('second') },
      ])
    );
    await assert.rejects((svc as any).extractToGame(collisionPath, game), /case-insensitive|collision/i);

    // 5. Expansion bomb (3 MiB of zeros deflated to ~3 KB)
    const bombPath = path.join(root, 'bomb.zip');
    await fs.writeFile(
      bombPath,
      buildZip([{ name: 'Data/huge.bin', data: Buffer.alloc(3 * 1024 * 1024, 0), compress: true }])
    );
    await assert.rejects(
      inspectArchiveEntries(bombPath, { maxExpandedBytes: 1024 * 1024, maxExpansionRatio: 20 }),
      /exceeds.*limit|expansion ratio/i
    );
    await assert.rejects((svc as any).extractToGame(bombPath, game), /exceeds.*limit|expansion ratio/i);

    // Verify game directory remains completely untouched after all 5 attacks
    assert.deepEqual(await fs.readdir(game), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('AbortSignal cleanly cancels extraction and tar path is qualified to System32 on Windows', async () => {
  if (process.platform === 'win32') {
    const tarPath = getSystemTarPath();
    assert.ok(path.isAbsolute(tarPath), 'tar path must be absolute');
    assert.match(tarPath, /System32\\tar\.exe$/i);
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-extract-cancel-'));
  try {
    const storage = path.join(root, 'storage');
    const game = path.join(root, 'game');
    await fs.mkdir(game, { recursive: true });

    // Create a multi-file archive so extraction takes measurable work
    const entries: ZipEntrySpec[] = [];
    for (let i = 0; i < 40; i++) {
      entries.push({ name: `Data/file-${i}.dat`, data: Buffer.alloc(4096, i & 0xff) });
    }
    const zipPath = path.join(root, 'multi.zip');
    await fs.writeFile(zipPath, buildZip(entries));

    const svc = new GraphicsPackService(storage);

    // Pre-aborted signal rejects immediately without writing anything
    const preAborted = new AbortController();
    preAborted.abort(new Error('User cancelled'));
    await assert.rejects((svc as any).extractToGame(zipPath, game, preAborted.signal), /cancel|abort/i);
    assert.deepEqual(await fs.readdir(game), []);

    // Live abort during extraction cleans up staging directory and rejects
    const liveController = new AbortController();
    const extractPromise = (svc as any).extractToGame(zipPath, game, liveController.signal);
    liveController.abort(new Error('Extraction cancelled by test'));
    await assert.rejects(extractPromise, /cancel|abort/i);
    const stagingDir = path.join(storage, 'r2-staging');
    if (fsSync.existsSync(stagingDir)) {
      assert.deepEqual(await fs.readdir(stagingDir), [], 'Staging temp dir must be cleaned up after cancel');
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('OneDrive-redirected documentsDir option is respected for SkyrimPrefs.ini enforcement', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-onedrive-docs-'));
  try {
    const storage = path.join(root, 'storage');
    const oneDriveDocs = path.join(root, 'OneDrive', 'Documents');
    const prefsDir = path.join(oneDriveDocs, 'My Games', 'Skyrim Special Edition');
    await fs.mkdir(prefsDir, { recursive: true });
    const prefsPath = path.join(prefsDir, 'SkyrimPrefs.ini');
    await fs.writeFile(
      prefsPath,
      '[Display]\r\nbSAOEnable=1\r\nbDrawLandShadows=0\r\n[Trees]\r\nuiMaxSkinnedTreesToRender=80\r\n',
      'utf8'
    );

    const svc = new GraphicsPackService(storage, { documentsDir: oneDriveDocs });
    await (svc as any).enforceSkyrimPrefs();

    const updated = await fs.readFile(prefsPath, 'utf8');
    assert.match(updated, /uiMaxSkinnedTreesToRender=300/);
    assert.match(updated, /bSAOEnable=0/);
    assert.match(updated, /bDrawLandShadows=1/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('RuntimePreparation loadPolicy offline fallback on HTTP 503 and network errors still enforces Ed25519, expiry, and anti-rollback', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-runtime-fallback-'));
  const grant = await createManagedFixture();
  try {
    const keyPair = generateKeyPairSync('ed25519');
    const trust = {
      test: {
        publicKey: keyPair.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
        environment: 'test' as const,
        revoked: false,
      },
    };

    const makeCohortEnvelope = (overrides: Partial<RuntimeCohort> = {}) => {
      const body: RuntimeCohort = {
        schemaVersion: 1,
        kind: 'frostveil-steam-runtime',
        runtime: '1.6.1170.0',
        appId: '489830',
        language: 'english',
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        depots: [{ id: '489833', manifest: '1914580699073641964' }],
        files: [{ path: 'SkyrimSE.exe', size: 6, sha256: sha256('target'), depot: '489833' }],
        creations: [],
        managedFiles: [],
        pluginOrder: [],
        configuration: {
          pluginsBase64: '',
          loadorderBase64: '',
        },
        helper: { version: '3.4.0', size: 1, sha256: sha256('h') },
        acquisition: { verified: true, receiptSha256: sha256('receipt') },
        ...overrides,
      };
      const payload = Buffer.from(JSON.stringify(body), 'utf8');
      return {
        keyId: 'test',
        payloadBase64: payload.toString('base64'),
        signatureBase64: sign(null, payload, keyPair.privateKey).toString('base64'),
      };
    };

    const bundledPath = path.join(root, 'runtime-1170.json');
    const validBundledEnv = makeCohortEnvelope({
      createdAt: new Date(Date.now() - 120_000).toISOString(),
    });
    await fs.writeFile(bundledPath, JSON.stringify(validBundledEnv), 'utf8');

    const service = new RuntimePreparation(root, bundledPath, undefined, undefined, {
      keys: trust,
      fixture: true,
    });

    // 1. HTTP 503 falls back to valid Ed25519-verified bundled policy
    let mock = t.mock.method(globalThis, 'fetch', async () => new Response('Service Unavailable', { status: 503 }));
    const from503 = await (service as any).loadPolicy(new AbortController().signal);
    assert.equal(from503.runtime, '1.6.1170.0');
    mock.mock.restore();

    // 2. Transient network error (ECONNREFUSED / fetch failed) falls back to valid bundled policy
    mock = t.mock.method(globalThis, 'fetch', async () => {
      const err = new TypeError('fetch failed') as TypeError & { cause?: { code: string } };
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    });
    const fromNetErr = await (service as any).loadPolicy(new AbortController().signal);
    assert.equal(fromNetErr.runtime, '1.6.1170.0');
    mock.mock.restore();

    // 3. Internal timeout (AbortError) when user did NOT abort falls back to valid bundled policy
    mock = t.mock.method(globalThis, 'fetch', async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    const fromTimeout = await (service as any).loadPolicy(new AbortController().signal);
    assert.equal(fromTimeout.runtime, '1.6.1170.0');
    mock.mock.restore();

    // 4. User-initiated cancellation MUST NOT fall back
    const userCancel = new AbortController();
    userCancel.abort(new Error('User cancelled'));
    await assert.rejects((service as any).loadPolicy(userCancel.signal), /cancel|abort/i);

    // 5. Tampered remote policy (HTTP 200 with bad signature) MUST NOT fall back to bundled policy
    const badRemote = { ...validBundledEnv, signatureBase64: Buffer.alloc(64, 0xbb).toString('base64') };
    mock = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(badRemote), { status: 200 }));
    await assert.rejects((service as any).loadPolicy(new AbortController().signal), /signature invalid/i);
    mock.mock.restore();

    // 6. Tampered bundled policy MUST be rejected even on HTTP 503
    await fs.writeFile(bundledPath, JSON.stringify(badRemote), 'utf8');
    mock = t.mock.method(globalThis, 'fetch', async () => new Response('down', { status: 503 }));
    await assert.rejects((service as any).loadPolicy(new AbortController().signal), /signature invalid/i);
    mock.mock.restore();

    // 7. Expired bundled policy MUST be rejected even on HTTP 503
    const expiredBundled = makeCohortEnvelope({
      createdAt: new Date(Date.now() - 86_400_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    await fs.writeFile(bundledPath, JSON.stringify(expiredBundled), 'utf8');
    mock = t.mock.method(globalThis, 'fetch', async () => new Response('down', { status: 503 }));
    await assert.rejects((service as any).loadPolicy(new AbortController().signal), /expired/i);
    mock.mock.restore();

    // 8. Anti-rollback via ledger(): once a newer remote policy is accepted, falling back to an older bundled policy is rejected
    const store = await MetadataStore.create(grant);
    const newerRemote = makeCohortEnvelope({
      createdAt: new Date(Date.now() - 10_000).toISOString(),
    });
    await fs.writeFile(bundledPath, JSON.stringify(validBundledEnv), 'utf8');

    mock = t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(newerRemote), { status: 200 }));
    const remotePolicy = await (service as any).loadPolicy(new AbortController().signal);
    await (service as any).ledger(store, remotePolicy);
    mock.mock.restore();

    // Now simulate outage -> loads older bundled policy -> ledger rejects rollback!
    mock = t.mock.method(globalThis, 'fetch', async () => new Response('down', { status: 503 }));
    const olderBundledPolicy = await (service as any).loadPolicy(new AbortController().signal);
    await assert.rejects((service as any).ledger(store, olderBundledPolicy), /stale|conflicting/i);
    mock.mock.restore();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(grant.directory, { recursive: true, force: true });
  }
});
