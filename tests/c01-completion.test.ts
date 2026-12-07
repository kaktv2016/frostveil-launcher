import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {getDictionaryKeys, localizeUpdateMessage, t} from '../src/shared/i18n';
import {serializeRedactedSupportBundle} from '../src/main/diagnostics-export';
import {DiscordRpcClient} from '../src/main/discord-rpc';
import {LauncherUpdateService, type UpdateEngine} from '../src/main/launcher-update-service';
import {NsisEngine} from '../src/main/updater-engine';
import {
  LAUNCHER_MANIFEST_ASSET,
  authenticateLauncherUpdate,
  signLauncherUpdateManifest,
  type LauncherUpdateManifest,
  type LauncherUpdateSource,
  type LauncherUpdateTransport,
} from '../src/main/update-integrity';
import type {Dashboard} from '../src/shared/contracts';

function makeSignedReleaseFixture(version: string, nowMs: number) {
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const installerBytes = Buffer.from(`fake-installer-${version}`);
  const sha256 = createHash('sha256').update(installerBytes).digest('hex');
  const sha512 = createHash('sha512').update(installerBytes).digest('base64');
  const manifest: LauncherUpdateManifest = {
    schemaVersion: 1,
    owner: 'kaktv2016',
    repo: 'frostveil-launcher',
    channel: 'stable',
    keyId: 'test-c01-key',
    version,
    tag: `v${version}`,
    publishedAt: new Date(nowMs - 60_000).toISOString(),
    expiresAt: new Date(nowMs + 86_400_000).toISOString(),
    minimumLauncherVersion: '0.1.0',
    releaseNotes: `Release ${version}`,
    installer: {
      assetId: 4001,
      assetName: `SkyrimRPLauncher-${version}-x64.exe`,
      size: installerBytes.length,
      sha256,
      sha512,
    },
  };
  const envelope = signLauncherUpdateManifest(manifest, privateKey);
  const envelopeBytes = Buffer.from(JSON.stringify(envelope), 'utf8');
  const release = {
    id: 1001,
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    published_at: manifest.publishedAt,
    body: manifest.releaseNotes,
    assets: [
      {
        id: 4000,
        name: LAUNCHER_MANIFEST_ASSET,
        size: envelopeBytes.length,
        state: 'uploaded',
        digest: `sha256:${createHash('sha256').update(envelopeBytes).digest('hex')}`,
      },
      {
        id: 4001,
        name: manifest.installer.assetName,
        size: installerBytes.length,
        state: 'uploaded',
        digest: `sha256:${sha256}`,
      },
    ],
  };
  const source: LauncherUpdateSource = {
    mode: 'disposable-test',
    owner: 'kaktv2016',
    repo: 'frostveil-launcher',
    channel: 'stable',
    keys: {
      'test-c01-key': {
        publicKey: publicKey.export({type: 'spki', format: 'pem'}).toString(),
        environment: 'test',
        revoked: false,
        expiresAt: new Date(nowMs + 7 * 86_400_000).toISOString(),
      },
    },
  };
  return {manifest, envelope, release, source};
}

test('C01: Thai and English dictionaries have 100% parity and cover Storage, Packs, Diagnostics Preview, and Discord keys', () => {
  const thKeys = getDictionaryKeys('th');
  const enKeys = getDictionaryKeys('en');
  assert.deepEqual(thKeys, enKeys);
  assert.ok(thKeys.length >= 335, `Expected expanded i18n keys, got ${thKeys.length}`);
  assert.notEqual(t('th', 'storage.title'), t('en', 'storage.title'));
  assert.notEqual(t('th', 'packs.serverTitle'), t('en', 'packs.serverTitle'));
  assert.notEqual(t('th', 'diag.previewTitle'), t('en', 'diag.previewTitle'));
  assert.notEqual(t('th', 'discord.status.awaiting-app-id'), t('en', 'discord.status.awaiting-app-id'));
  assert.ok(
    localizeUpdateMessage('th', 'Local build is newer than the latest published stable release (v0.1.35)').includes('v0.1.35')
  );
  assert.ok(
    localizeUpdateMessage('en', 'Local build is newer than the latest published stable release (v0.1.35)').includes('v0.1.35')
  );
});

test('C01: Redacted Support Bundle preview includes V3 motion settings and scrubs secrets', () => {
  const state: Dashboard = {
    version: '0.2.0',
    settings: {
      schemaVersion: 2,
      directory: 'C:\\Users\\AliceSecret\\Steam\\Skyrim',
      channel: 'stable',
      language: 'th',
      reducedMotion: true,
      lowPerformanceMode: true,
      startupAnimation: false,
    },
    scan: null,
    backup: null,
    events: ['Failed at C:\\Users\\AliceSecret\\secret.txt token=ghp_1234567890abcdef1234567890abcdef1234'],
  };
  const preview = serializeRedactedSupportBundle(state);
  const parsed = JSON.parse(preview.json);
  assert.equal(parsed.settings.reducedMotion, true);
  assert.equal(parsed.settings.lowPerformanceMode, true);
  assert.equal(parsed.settings.startupAnimation, false);
  assert.equal(parsed.settings.hasDirectory, true);
  assert.equal(preview.json.includes('AliceSecret'), false);
  assert.equal(preview.json.includes('ghp_1234567890'), false);
  assert.ok(preview.bytes > 0 && preview.bytes <= 2 * 1024 * 1024);
});

test('C01: DiscordRpcClient exposes localizable statusKey across states', async () => {
  const unconfigured = new DiscordRpcClient(null, []);
  assert.equal(unconfigured.snapshot().statusKey, 'disabled');
  await unconfigured.setEnabled(true);
  assert.equal(unconfigured.snapshot().statusKey, 'awaiting-app-id');
  await unconfigured.setEnabled(false);
  assert.equal(unconfigured.snapshot().statusKey, 'disabled');

  const noClient = new DiscordRpcClient('123456789', ['/nonexistent-pipe-c01-test']);
  await noClient.setEnabled(true);
  assert.equal(noClient.snapshot().statusKey, 'not-detected');
  await noClient.dispose();
});

test('C01: Updater distinguishes legitimate local dev-ahead build while keeping anti-rollback & signature security intact', async () => {
  const nowMs = Date.now();
  const {envelope, release, source} = makeSignedReleaseFixture('0.1.35', nowMs);

  // 1. Default strict mode (production): older published version MUST still throw ERR_UPDATER_DOWNGRADE
  assert.throws(
    () => authenticateLauncherUpdate(envelope, source, release, '0.2.0', () => nowMs),
    (err: {code?: string}) => err.code === 'ERR_UPDATER_DOWNGRADE'
  );

  // 2. Local dev-ahead mode: valid signed older release -> informational up-to-date, download/install stays blocked
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-c01-updater-'));
  try {
    const transport: LauncherUpdateTransport = {
      async json(apiPath: string) {
        if (apiPath === '/releases/latest') return release;
        if (apiPath === '/releases/assets/4000') return envelope;
        throw Error(`Unexpected path: ${apiPath}`);
      },
      async downloadFile() {
        throw Error('downloadFile must never be called for ahead-of-release build');
      },
    } as unknown as LauncherUpdateTransport;

    const engine = new NsisEngine([], {
      source,
      transport,
      storageDir: tmpDir,
      installedVersion: '0.2.0',
      allowDevBuildAhead: true,
      now: () => nowMs,
    });
    const service = new LauncherUpdateService(engine, {
      version: '0.2.0',
      checkEnabled: true,
      downloadTrusted: true,
      installed: true,
      now: () => nowMs,
      gameRunning: async () => false,
    });
    await service.check();
    const snap = service.snapshot();
    assert.equal(snap.state, 'up-to-date');
    assert.equal(snap.canDownload, false);
    assert.equal(snap.canInstall, false);
    assert.equal(snap.availableVersion, '0.1.35');
    assert.match(snap.message, /Local build is newer.*v0\.1\.35/i);
    // Download MUST still be impossible on engine
    await assert.rejects(() => engine.download(), (err: {code?: string}) => err.code === 'ERR_UPDATER_INVALID_SIGNATURE');

    // 3. Even with allowDevBuildAhead=true, tampered signature MUST STILL fail closed!
    const tampered = {...envelope, signatureBase64: 'A'.repeat(86) + '=='};
    assert.throws(
      () => authenticateLauncherUpdate(tampered, source, release, '0.2.0', () => nowMs, {allowDevBuildAhead: true}),
      (err: {code?: string}) => err.code === 'ERR_UPDATER_INVALID_SIGNATURE'
    );
  } finally {
    await fs.rm(tmpDir, {recursive: true, force: true});
  }
});

test('C01: Updater 30s throttle updates transient error feedback without masking security rejections', async () => {
  let currentNow = 100_000;
  let nextErr: Error | null = Object.assign(Error('timeout'), {code: 'ETIMEDOUT'});
  class MockEngine extends EventEmitter implements UpdateEngine {
    async check() {
      if (nextErr) throw nextErr;
      return null;
    }
    async download() {}
    install() {}
    cancel() {}
  }

  const transientSvc = new LauncherUpdateService(new MockEngine(), {
    version: '0.2.0',
    checkEnabled: true,
    downloadTrusted: true,
    installed: true,
    now: () => currentNow,
    gameRunning: async () => false,
  });
  await transientSvc.check();
  assert.equal(transientSvc.snapshot().state, 'error');
  currentNow += 5_000;
  await transientSvc.check();
  assert.match(transientSvc.snapshot().message, /wait briefly before checking again/i);

  // Security failures MUST set publisherTrust='rejected' and NEVER be overwritten by throttle feedback
  const securityCodes = [
    'ERR_UPDATER_INVALID_SIGNATURE',
    'ERR_UPDATER_REVOKED_KEY',
    'ERR_UPDATER_EXPIRED_KEY',
    'ERR_UPDATER_UNKNOWN_PUBLISHER',
    'ERR_UPDATER_INSTALLER_REPLACED',
    'ERR_UPDATER_DOWNGRADE',
  ];
  for (const code of securityCodes) {
    nextErr = Object.assign(Error(`security failure ${code}`), {code});
    currentNow += 35_000;
    await transientSvc.check();
    assert.equal(transientSvc.snapshot().publisherTrust, 'rejected', `Expected rejected for ${code}`);
    const secMsg = transientSvc.snapshot().message;
    currentNow += 5_000;
    await transientSvc.check();
    assert.equal(transientSvc.snapshot().message, secMsg, `30s throttle must not mask ${code}`);
  }
});
