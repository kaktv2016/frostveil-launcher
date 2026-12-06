import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

const root = process.cwd();
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const bootstrapSrc = await fs.readFile(path.join(root, 'src/main/update-bootstrap.ts'), 'utf8');
const integritySrc = await fs.readFile(path.join(root, 'src/main/update-integrity.ts'), 'utf8');
const modpackSrc = await fs.readFile(path.join(root, 'src/main/modpack/service.ts'), 'utf8');
const mainSrc = await fs.readFile(path.join(root, 'src/main/index.ts'), 'utf8');
const preloadSrc = await fs.readFile(path.join(root, 'src/preload/index.ts'), 'utf8');

const trustedMatch = bootstrapSrc.match(/trustedPublisherNames\s*:\s*\[([^\]]*)\]/);
const trustedPublishersConfigured = Boolean(trustedMatch && trustedMatch[1].trim().length > 0);
const mandatoryPackEnabled = /export\s+const\s+mandatoryPackPolicy\s*=\s*true/.test(modpackSrc);
const hasRetailRestoreIpc = /['"]restore-runtime['"]/.test(preloadSrc) || /handler\(['"]restore-runtime['"]/.test(mainSrc);
const hasDevModeGate = /const\s+devMode\s*=/.test(mainSrc);
const graphicsSignedRequired = /requireSignedManifest\s*:\s*true/.test(mainSrc);

const report = {
  checkedAt: new Date().toISOString(),
  version: pkg.version,
  perMachine: pkg.build?.nsis?.perMachine ?? false,
  checks: {
    leastPrivilegePerUser: pkg.build?.nsis?.perMachine === false,
    retailRestoreIpcRemoved: !hasRetailRestoreIpc,
    devModeGatedInMain: hasDevModeGate,
    ed25519PinsPresent: /BEGIN PUBLIC KEY/.test(integritySrc),
    graphicsSignedRequired,
    trustedPublishersConfigured,
    mandatoryPackEnabled,
  },
  publicReleaseReady: false,
  publicReleaseStatus: 'BLOCKED / PENDING_OWNER',
  blockingPrerequisites: [
    ...(!trustedPublishersConfigured ? ['Windows EV / Trusted Signing certificate and trustedPublisherNames'] : []),
    ...(!graphicsSignedRequired ? ['Sign R2 frostveil-graphics-manifest.json and enable requireSignedManifest: true'] : []),
    ...(!mandatoryPackEnabled ? ['mandatoryPackPolicy activation after public server pack lock'] : []),
    'Production HTTPS reverse proxy for /api/status',
    'Production R2 signed CAS & manifest publishing',
    'Fresh Windows 11 SmartScreen & upgrade acceptance',
  ],
};

// Optional artifact SHA-256 verification when --artifact <path> is supplied
const artIdx = process.argv.indexOf('--artifact');
if (artIdx >= 0 && process.argv[artIdx + 1]) {
  const artPath = path.resolve(process.argv[artIdx + 1]);
  const bytes = await fs.readFile(artPath);
  report.artifact = {
    path: artPath,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

console.log(JSON.stringify(report, null, 2));
if (!report.checks.leastPrivilegePerUser || !report.checks.retailRestoreIpcRemoved || !report.checks.ed25519PinsPresent) {
  process.exitCode = 1;
}
