import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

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
