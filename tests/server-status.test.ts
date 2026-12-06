import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  defaultServerEndpoint,
  inspectBundledMetadataHealth,
  probeServerStatus,
  validateStatusUrl,
} from '../src/main/server-status';

test('validateStatusUrl allows HTTPS and 127.0.0.1 HTTP, rejects remote HTTP and credentials', () => {
  assert.equal(validateStatusUrl('http://127.0.0.1:3000/api/status').hostname, '127.0.0.1');
  assert.equal(validateStatusUrl('https://status.frostveil-rp.com/api/status').protocol, 'https:');
  assert.throws(() => validateStatusUrl('http://example.com/api/status'), /HTTPS|loopback/i);
  assert.throws(() => validateStatusUrl('https://user:pass@status.frostveil-rp.com/api/status'), /credentials/i);
});

test('probeServerStatus parses valid live server payload and rejects malformed or oversized payloads', async () => {
  const online = await probeServerStatus(
    defaultServerEndpoint,
    async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          online: true,
          name: 'Frostveil Realm\x00',
          players: 3,
          maxPlayers: 50,
          gamePort: 7777,
          uptimeSeconds: 420,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
  );
  assert.equal(online.state, 'online');
  assert.equal(online.name, 'Frostveil Realm');
  assert.equal(online.players, 3);
  assert.equal(online.maxPlayers, 50);
  assert.equal(online.uptimeSeconds, 420);
  assert.ok(typeof online.pingMs === 'number' && online.pingMs >= 1);

  const malformed = await probeServerStatus(
    defaultServerEndpoint,
    async () => new Response(JSON.stringify({ schemaVersion: 1, online: true, players: -1, maxPlayers: 5 }), { status: 200 }),
  );
  assert.equal(malformed.state, 'offline');
  assert.match(malformed.error ?? '', /Invalid/);

  const oversized = await probeServerStatus(
    defaultServerEndpoint,
    async () => new Response('x'.repeat(20 * 1024), { status: 200 }),
  );
  assert.equal(oversized.state, 'offline');
  assert.match(oversized.error ?? '', /bound/i);

  const unreachable = await probeServerStatus(defaultServerEndpoint, async () => {
    throw new Error('ECONNREFUSED');
  });
  assert.equal(unreachable.state, 'unreachable');
  assert.match(unreachable.error ?? '', /unreachable/i);
});

test('inspectBundledMetadataHealth classifies ok, expiring-soon, and expired runtime metadata', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-meta-health-'));
  try {
    const now = Date.parse('2026-12-06T12:00:00.000Z');
    const writePolicy = async (expiresAt: string) => {
      const file = path.join(dir, 'runtime.json');
      await fs.writeFile(
        file,
        JSON.stringify({ payloadBase64: Buffer.from(JSON.stringify({ expiresAt })).toString('base64') }),
      );
      return file;
    };
    const ok = await inspectBundledMetadataHealth(await writePolicy('2026-12-13T12:00:00.000Z'), now);
    assert.equal(ok.runtimeStatus, 'ok');
    assert.equal(ok.runtimeHoursRemaining, 168);

    const soon = await inspectBundledMetadataHealth(await writePolicy('2026-12-07T12:00:00.000Z'), now);
    assert.equal(soon.runtimeStatus, 'expiring-soon');
    assert.equal(soon.runtimeHoursRemaining, 24);

    const expired = await inspectBundledMetadataHealth(await writePolicy('2026-12-06T11:00:00.000Z'), now);
    assert.equal(expired.runtimeStatus, 'expired');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
