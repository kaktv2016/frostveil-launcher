import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  classifyError,
  formatIpcErrorMessage,
  parseIpcError,
  redactSensitiveText,
  stripElectronIpcPrefix,
} from '../src/shared/errors';
import {getDictionaryKeys, localizeUpdateMessage, t} from '../src/shared/i18n';
import {validatePreferencePatch, validateSettings} from '../src/main/authorization';
import {durableWriteJson, loadSettingsWithMigration} from '../src/main/settings';

test('i18n dictionaries have 100% key parity between Thai and English', () => {
  const thKeys = getDictionaryKeys('th');
  const enKeys = getDictionaryKeys('en');
  assert.deepEqual(thKeys, enKeys);
  assert.ok(thKeys.length >= 100);
  assert.equal(t('th', 'play.runningManaged'), 'กำลังเล่นอยู่');
  assert.equal(t('en', 'play.runningManaged'), 'GAME RUNNING');
  assert.equal(t('th', 'topbar.serverOnline', {players: 4, maxPlayers: 50}), 'ออนไลน์ · 4/50');
  assert.match(localizeUpdateMessage('th', 'Update rejected: version downgrade blocked'), /บล็อกการลดเวอร์ชัน/);
  assert.match(localizeUpdateMessage('en', 'Update rejected: version downgrade blocked'), /downgrade blocked/i);
});

test('error model strips raw Electron IPC prefix, classifies known errors, and preserves security severity', () => {
  const raw = "Error invoking remote method 'launcher:play': Error: Close Skyrim/SKSE before runtime preparation";
  assert.equal(stripElectronIpcPrefix(raw), 'Close Skyrim/SKSE before runtime preparation');
  const classified = classifyError(raw, 'op-test-1');
  assert.equal(classified.code, 'FV-LAUNCH-001');
  assert.equal(classified.messageKey, 'err.gameRunning');
  assert.equal(classified.suggestedAction, 'return-to-game');

  const sigErr = classifyError('Ed25519 signature verification failed for manifest', 'op-sec-1');
  assert.equal(sigErr.code, 'FV-SEC-001');
  assert.equal(sigErr.severity, 'security');

  const wire = formatIpcErrorMessage(sigErr);
  const roundTrip = parseIpcError(new Error(`Error invoking remote method 'launcher:play': Error: ${wire}`));
  assert.equal(roundTrip.code, 'FV-SEC-001');
  assert.equal(roundTrip.severity, 'security');
  assert.equal(roundTrip.operationId, 'op-sec-1');
});

test('redaction scrubs Windows usernames, SteamID64, tokens, and private IPs while preserving loopback', () => {
  const raw =
    'Failed reading C:\\Users\\John Doe\\Documents\\My Games token=supersecret123456 76561198012345678 from 192.168.1.42 vs 127.0.0.1';
  const clean = redactSensitiveText(raw);
  assert.ok(!clean.includes('John'));
  assert.ok(!clean.includes('Doe'));
  assert.ok(!clean.includes('supersecret123456'));
  assert.ok(!clean.includes('76561198012345678'));
  assert.ok(!clean.includes('192.168.1.42'));
  assert.ok(clean.includes('127.0.0.1'));
});

test('validateSettings accepts v1 and v2 schemas and rejects unknown or trust-override keys', () => {
  const v1 = validateSettings({directory: 'C:\\Games\\Skyrim', channel: 'stable'});
  assert.equal(v1.directory, 'C:\\Games\\Skyrim');
  assert.equal(v1.channel, 'stable');

  const v2 = validateSettings({
    schemaVersion: 2,
    directory: 'D:\\Steam\\Skyrim',
    channel: 'stable',
    language: 'en',
    closeBehavior: 'quit',
    minimizeOnLaunch: true,
    restoreOnExit: true,
    resourceSaver: true,
    startWithWindows: false,
    downloadLimitKBps: 2048,
    wallpaperId: 'aurora-peaks',
    notificationsEnabled: true,
    notificationSound: false,
    discordRpc: false,
    reducedMotion: true,
    windowBounds: {x: 100, y: 80, width: 1280, height: 760, maximized: false},
  });
  assert.equal(v2.downloadLimitKBps, 2048);

  assert.throws(() => validateSettings({directory: '', channel: 'stable', trustOverride: true}));
  assert.throws(() => validateSettings({directory: '', channel: 'stable', mandatoryPackPolicy: false}));
  assert.throws(() => validateSettings({directory: '', channel: 'stable', downloadLimitKBps: 50})); // below 256 KB/s
  assert.throws(() => validateSettings({directory: 'relative/path', channel: 'stable'}));
  assert.throws(() => validateSettings({directory: '\\\\attacker\\share\\Skyrim', channel: 'stable'}));
  assert.throws(() => validatePreferencePatch({directory: 'C:\\Windows\\System32'}));
  assert.throws(() => validatePreferencePatch({channel: 'beta'}));
  assert.throws(() => validatePreferencePatch({schemaVersion: 2}));
  assert.deepEqual(validatePreferencePatch({language: 'en', minimizeOnLaunch: false}), {
    language: 'en',
    minimizeOnLaunch: false,
  });
});

test('loadSettingsWithMigration losslessly migrates v0.1.35 settings and backs up corrupt JSON', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fv-settings-'));
  try {
    const file = path.join(tmp, 'settings.json');
    await fs.writeFile(file, JSON.stringify({directory: 'D:\\SteamLibrary\\Skyrim', channel: 'stable'}));
    const migrated = await loadSettingsWithMigration(file);
    assert.equal(migrated.migrated, true);
    assert.equal(migrated.recoveredFromCorrupt, false);
    assert.equal(migrated.settings.directory, 'D:\\SteamLibrary\\Skyrim');
    assert.equal(migrated.settings.schemaVersion, 2);
    assert.equal(migrated.settings.language, 'th');
    assert.equal(migrated.settings.minimizeOnLaunch, true);
    assert.equal(migrated.settings.discordRpc, false);

    // Corrupt recovery preserves original file as backup
    await fs.writeFile(file, '{corrupt json');
    const recovered = await loadSettingsWithMigration(file);
    assert.equal(recovered.recoveredFromCorrupt, true);
    assert.ok(recovered.backupPath);
    const bak = await fs.readFile(recovered.backupPath!, 'utf8');
    assert.equal(bak, '{corrupt json');

    // Atomic durableWriteJson leaves no stray temp files
    await durableWriteJson(file, recovered.settings);
    const entries = await fs.readdir(tmp);
    assert.equal(entries.some(e => e.endsWith('.tmp')), false);
  } finally {
    await fs.rm(tmp, {recursive: true, force: true});
  }
});
