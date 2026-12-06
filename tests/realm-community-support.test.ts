import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {probeServerStatus} from '../src/main/server-status';
import {evaluatePublicStatusProxyRoute} from '../src/main/status-proxy-policy';
import {
  buildDiagnosticSummaryText,
  buildRedactedSupportBundle,
  writeRedactedSupportBundle,
} from '../src/main/diagnostics-export';
import {fetchCommunityFeed, parseCommunityFeed, validateCommunityUrl} from '../src/main/community-feed';
import {DiscordRpcClient, decodeDiscordFrames, encodeDiscordFrame} from '../src/main/discord-rpc';
import type {Dashboard} from '../src/shared/contracts';

const testEndpoint = {
  id: 'frostveil-test',
  name: 'Frostveil Test',
  host: '127.0.0.1',
  gamePort: 7777,
  statusUrl: 'http://127.0.0.1:3000/api/status',
  mode: 'local-dev' as const,
};

test('probeServerStatus distinguishes online, maintenance, offline, unreachable, and malformed payloads', async () => {
  const online = await probeServerStatus(testEndpoint, async () =>
    new Response(
      JSON.stringify({
        schemaVersion: 1,
        online: true,
        name: 'Frostveil RP',
        players: 12,
        maxPlayers: 64,
        gamePort: 7777,
        uptimeSeconds: 300,
        scheduledRestartAt: '2026-12-07T04:00:00Z',
      }),
      {status: 200}
    )
  );
  assert.equal(online.state, 'online');
  assert.equal(online.players, 12);
  assert.ok((online.apiRttMs ?? 0) >= 1);
  assert.equal(online.scheduledRestartAt, '2026-12-07T04:00:00.000Z');

  const maint = await probeServerStatus(testEndpoint, async () =>
    new Response(
      JSON.stringify({
        schemaVersion: 1,
        online: false,
        status: 'maintenance',
        maintenanceMessage: 'Patch 0.2.0 deployment',
      }),
      {status: 200}
    )
  );
  assert.equal(maint.state, 'maintenance');
  assert.equal(maint.maintenanceMessage, 'Patch 0.2.0 deployment');

  const http503 = await probeServerStatus(testEndpoint, async () => new Response('maint', {status: 503}));
  assert.equal(http503.state, 'maintenance');

  const offline = await probeServerStatus(testEndpoint, async () =>
    new Response(JSON.stringify({schemaVersion: 1, online: false, status: 'offline'}), {status: 200})
  );
  assert.equal(offline.state, 'offline');

  const unreachable = await probeServerStatus(testEndpoint, async () => {
    throw new Error('ECONNREFUSED');
  });
  assert.equal(unreachable.state, 'unreachable');

  const malformed = await probeServerStatus(testEndpoint, async () =>
    new Response(JSON.stringify({schemaVersion: 1, online: true, players: -5, maxPlayers: 10}), {status: 200})
  );
  assert.equal(malformed.state, 'offline');
});

test('public status reverse-proxy route policy allows ONLY GET/HEAD /api/status and denies /rpc, /metrics, /data', () => {
  assert.equal(evaluatePublicStatusProxyRoute('GET', '/api/status').allowed, true);
  assert.equal(evaluatePublicStatusProxyRoute('HEAD', '/api/status').allowed, true);
  assert.equal(evaluatePublicStatusProxyRoute('POST', '/api/status').statusCode, 405);
  assert.equal(evaluatePublicStatusProxyRoute('POST', '/rpc/AdminService').statusCode, 403);
  assert.equal(evaluatePublicStatusProxyRoute('GET', '/RPC/Test').statusCode, 403);
  assert.equal(evaluatePublicStatusProxyRoute('GET', '/metrics').statusCode, 403);
  assert.equal(evaluatePublicStatusProxyRoute('GET', '/data/server-settings.json').statusCode, 403);
  assert.equal(evaluatePublicStatusProxyRoute('GET', '/api/status/../rpc/foo').statusCode, 403);
});

test('redacted support bundle & summary strip usernames, SteamIDs, tokens, and private IPs', async () => {
  const mockDashboard: Dashboard = {
    version: '0.2.0',
    settings: {directory: 'C:\\Users\\secretuser\\Games\\Skyrim', channel: 'stable', language: 'th'},
    scan: {
      directory: 'C:\\Users\\secretuser\\Games\\Skyrim',
      ready: false,
      runtime: '1.6.1170.0',
      skseLoader: '0.2.2.6',
      skseRuntime: '0.2.2.6',
      nativeLauncherAvailable: true,
      files: [],
      errors: ['Error at C:\\Users\\secretuser\\Documents token=abcd123456789 76561198123456789 192.168.10.22'],
      scannedAt: '2026-12-06T12:00:00.000Z',
    },
    backup: null,
    events: ['2026-12-06T12:00:00Z Bearer mySuperSecretJwtToken in C:\\Users\\secretuser\\AppData'],
  };

  const bundle = buildRedactedSupportBundle(mockDashboard);
  const raw = JSON.stringify(bundle);
  assert.ok(!raw.includes('secretuser'));
  assert.ok(!raw.includes('abcd123456789'));
  assert.ok(!raw.includes('76561198123456789'));
  assert.ok(!raw.includes('192.168.10.22'));
  assert.ok(!raw.includes('mySuperSecretJwtToken'));

  const summary = buildDiagnosticSummaryText(mockDashboard);
  assert.ok(!summary.includes('secretuser'));
  assert.ok(summary.includes('Frostveil Launcher v0.2.0'));

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-support-'));
  try {
    const out = path.join(tmp, 'support-bundle.json');
    const written = await writeRedactedSupportBundle(out, mockDashboard);
    assert.ok(written.bytes > 100 && written.bytes < 2 * 1024 * 1024);
    const saved = await fs.readFile(out, 'utf8');
    assert.ok(!saved.includes('secretuser'));
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
});

test('community feed validates schema, strips HTML, enforces URL allowlist, rejects >32 KiB, and falls back offline', async () => {
  const parsed = parseCommunityFeed(
    JSON.stringify({
      schemaVersion: 1,
      items: [
        {
          id: 'n1',
          kind: 'announcement',
          title: '<script>alert(1)</script>Patch v0.2.0',
          summary: 'New <b>CAS</b> updates',
          publishedAt: '2026-12-06T10:00:00Z',
          url: 'https://github.com/kaktv2016/frostveil-launcher',
        },
      ],
      links: {discord: 'https://discord.gg/frostveil'},
    })
  );
  assert.equal(parsed.status, 'loaded');
  assert.ok(!parsed.items[0]!.title.includes('<'));
  assert.ok(!parsed.items[0]!.summary.includes('<'));
  assert.equal(parsed.links.discord, 'https://discord.gg/frostveil');

  assert.throws(() => validateCommunityUrl('http://discord.gg/frostveil'));
  assert.throws(() => validateCommunityUrl('https://evil.example.com/phish'));
  assert.throws(() => parseCommunityFeed('x'.repeat(40 * 1024)));

  const fallback = await fetchCommunityFeed('http://127.0.0.1:9/feed.json', async () => {
    throw new Error('offline');
  });
  assert.equal(fallback.status, 'offline-fallback');
  assert.ok(fallback.items.length >= 1);
});

test('DiscordRpcClient defaults OFF, connects to local IPC pipe fixture when opted in, and clears on opt-out', async () => {
  const pipeName =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\frostveil-discord-test-${process.pid}-${Date.now()}`
      : path.join(os.tmpdir(), `fv-discord-${process.pid}-${Date.now()}.sock`);
  const received: Array<{op: number; payload: unknown}> = [];

  const server = net.createServer(socket => {
    socket.on('data', chunk => {
      const frames = decodeDiscordFrames(Buffer.from(chunk));
      for (const frame of frames) {
        received.push(frame);
        if (frame.op === 0) {
          socket.write(encodeDiscordFrame(1, {cmd: 'DISPATCH', evt: 'READY', data: {}}));
        }
      }
    });
  });

  await new Promise<void>(resolve => server.listen(pipeName, resolve));
  const rpc = new DiscordRpcClient('123456789012345678', [pipeName]);
  try {
    // Default OFF: never connects
    assert.equal(rpc.snapshot().enabled, false);
    await rpc.updateForGameState(true);
    assert.equal(received.length, 0);

    // Opt-in ON: handshake + coarse SET_ACTIVITY (no private IP/paths)
    await rpc.setEnabled(true);
    assert.equal(rpc.snapshot().connected, true);
    await new Promise(r => setTimeout(r, 80));
    const serialized = JSON.stringify(received);
    assert.ok(serialized.includes('Frostveil Skyrim RP'));
    assert.ok(!serialized.includes('127.0.0.1'));
    assert.ok(!serialized.includes('7777'));

    // Opt-out clears and disconnects cleanly
    await rpc.setEnabled(false);
    assert.equal(rpc.snapshot().connected, false);
  } finally {
    await rpc.dispose();
    server.close();
  }
});
