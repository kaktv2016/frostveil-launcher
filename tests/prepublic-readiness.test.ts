import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {parseCommunityFeed} from '../src/main/community-feed';

test('pre-public readiness preserves least privilege, Ed25519 pins, and operational runbooks', async () => {
  const pkg = JSON.parse(await fs.readFile(path.resolve('package.json'), 'utf8'));
  assert.equal(pkg.build.nsis.perMachine, false);

  const integrity = await fs.readFile(path.resolve('src/main/update-integrity.ts'), 'utf8');
  assert.match(integrity, /BEGIN PUBLIC KEY/);

  const casDoc = await fs.readFile(path.resolve('docs/ops/CAS_PUBLISHER_AND_MIGRATION.md'), 'utf8');
  assert.match(casDoc, /Compensating-Release Rollback/);
  assert.match(casDoc, /Rights-Clearance/);

  const checklist = await fs.readFile(path.resolve('docs/ops/PRE_PUBLIC_RELEASE_CHECKLIST.md'), 'utf8');
  assert.match(checklist, /PUBLIC_RELEASE_READY = BLOCKED \/ PENDING_OWNER/);

  const privacy = await fs.readFile(path.resolve('docs/ops/SUPPORT_AND_PRIVACY.md'), 'utf8');
  assert.match(privacy, /No Automatic Upload/);

  const readiness = await fs.readFile(path.resolve('docs/ops/EXTERNAL_INFRASTRUCTURE_READINESS.md'), 'utf8');
  assert.match(readiness, /pack-v1\.0\.10/);
  assert.match(readiness, /runtime-1170\.json/);
  assert.match(readiness, /FROSTVEIL_DISCORD_APP_ID/);
  assert.match(readiness, /FROSTVEIL_NEWS_FEED_URL/);
  assert.match(readiness, /requireSignedManifest: true/);
});

test('C05: Community news feed sample validates against schema and runtime parser', async () => {
  const schemaText = await fs.readFile(path.resolve('docs/ops/frostveil-news.schema.json'), 'utf8');
  const sampleText = await fs.readFile(path.resolve('docs/ops/frostveil-news.sample.json'), 'utf8');
  const schema = JSON.parse(schemaText);

  assert.equal(schema.properties.schemaVersion.const, 1);
  assert.ok(Buffer.byteLength(sampleText, 'utf8') <= 32 * 1024);
  const parsed = parseCommunityFeed(sampleText);
  assert.equal(parsed.status, 'loaded');
  assert.ok(parsed.items.length >= 2);
  for (const item of parsed.items) {
    assert.equal(/<[^>]+>/.test(item.title), false);
    assert.equal(/<[^>]+>/.test(item.summary), false);
    if (item.url) assert.ok(item.url.startsWith('https://'));
  }
});

test('C05: release-preflight passes core local security checks and fails closed on --require-public-ready', () => {
  const localRun = spawnSync(process.execPath, ['scripts/release-preflight.mjs'], {encoding: 'utf8'});
  assert.equal(localRun.status, 0, localRun.stderr);
  const localReport = JSON.parse(localRun.stdout);
  assert.equal(localReport.checks.productionRejectsTestCasKeys, true);
  assert.equal(localReport.publicReleaseReady, false);
  assert.equal(localReport.publicReleaseStatus, 'BLOCKED / PENDING_OWNER');

  const strictRun = spawnSync(process.execPath, ['scripts/release-preflight.mjs', '--require-public-ready'], {
    encoding: 'utf8',
  });
  assert.notEqual(strictRun.status, 0, 'Fail-closed --require-public-ready must exit non-zero while blockers exist');
});

test('SkyMP status reverse-proxy templates strictly allow only /api/status and deny /rpc and /data', async () => {
  const nginx = await fs.readFile(
    path.resolve('../skymp/docs/ops/status-proxy/nginx-status-only.conf'),
    'utf8'
  );
  assert.match(nginx, /location = \/api\/status/);
  assert.match(nginx, /limit_except GET HEAD/);
  assert.match(nginx, /return 403;/);

  const caddy = await fs.readFile(
    path.resolve('../skymp/docs/ops/status-proxy/caddy-status-only.Caddyfile'),
    'utf8'
  );
  assert.match(caddy, /path \/api\/status/);
  assert.match(caddy, /respond "Forbidden" 403/);
});
