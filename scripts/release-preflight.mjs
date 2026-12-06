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
const casConfigSrc = await fs.readFile(path.join(root, 'src/main/cas/distribution-config.ts'), 'utf8');
const serverStatusSrc = await fs.readFile(path.join(root, 'src/main/server-status.ts'), 'utf8');

const trustedMatch = bootstrapSrc.match(/trustedPublisherNames\s*:\s*\[([^\]]*)\]/);
const trustedPublishersConfigured = Boolean(trustedMatch && trustedMatch[1].trim().length > 0);
const mandatoryPackEnabled = /export\s+const\s+mandatoryPackPolicy\s*=\s*true/.test(modpackSrc);
const hasRetailRestoreIpc = /['"]restore-runtime['"]/.test(preloadSrc) || /handler\(['"]restore-runtime['"]/.test(mainSrc);
const hasDevModeGate = /const\s+devMode\s*=/.test(mainSrc);
const graphicsSignedRequired = /requireSignedManifest\s*:\s*true/.test(mainSrc);
const prodCasRejectsTestKeys =
  /allowTestKeys:\s*false/.test(casConfigSrc) &&
  /allowLoopbackHttp:\s*false/.test(casConfigSrc) &&
  /if\s*\(input\.isPackaged\s*&&\s*!input\.devMode\)/.test(casConfigSrc);
const prodCasEnabled = /PRODUCTION_CAS_CONFIG[\s\S]{0,400}enabled:\s*true/.test(casConfigSrc);
const publicHttpsStatusConfigured = /defaultServerEndpoint\s*=\s*['"]https:\/\//.test(serverStatusSrc);

const blockingPrerequisites = [
  ...(!trustedPublishersConfigured ? ['Windows EV / Trusted Signing certificate and trustedPublisherNames'] : []),
  ...(!graphicsSignedRequired ? ['Sign R2 frostveil-graphics-manifest.json and enable requireSignedManifest: true'] : []),
  ...(!mandatoryPackEnabled ? ['mandatoryPackPolicy activation after public server pack lock'] : []),
  ...(!publicHttpsStatusConfigured ? ['Production HTTPS reverse proxy for /api/status'] : []),
  ...(!prodCasEnabled ? ['Production R2 signed CAS & manifest publishing + public trust key pin'] : []),
  'Fresh Windows 11 SmartScreen & upgrade acceptance',
];

const publicReleaseReady =
  pkg.build?.nsis?.perMachine === false &&
  !hasRetailRestoreIpc &&
  hasDevModeGate &&
  /BEGIN PUBLIC KEY/.test(integritySrc) &&
  prodCasRejectsTestKeys &&
  trustedPublishersConfigured &&
  graphicsSignedRequired &&
  mandatoryPackEnabled &&
  publicHttpsStatusConfigured &&
  prodCasEnabled &&
  blockingPrerequisites.length === 0;

const report = {
  checkedAt: new Date().toISOString(),
  version: pkg.version,
  perMachine: pkg.build?.nsis?.perMachine ?? false,
  checks: {
    leastPrivilegePerUser: pkg.build?.nsis?.perMachine === false,
    retailRestoreIpcRemoved: !hasRetailRestoreIpc,
    devModeGatedInMain: hasDevModeGate,
    ed25519PinsPresent: /BEGIN PUBLIC KEY/.test(integritySrc),
    productionRejectsTestCasKeys: prodCasRejectsTestKeys,
    graphicsSignedRequired,
    trustedPublishersConfigured,
    mandatoryPackEnabled,
    publicHttpsStatusConfigured,
    prodCasEnabled,
  },
  publicReleaseReady,
  publicReleaseStatus: publicReleaseReady ? 'READY_FOR_OWNER_SIGNOFF' : 'BLOCKED / PENDING_OWNER',
  blockingPrerequisites,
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

const requirePublicReady = process.argv.includes('--require-public-ready');
const coreSecurityOk =
  report.checks.leastPrivilegePerUser &&
  report.checks.retailRestoreIpcRemoved &&
  report.checks.devModeGatedInMain &&
  report.checks.ed25519PinsPresent &&
  report.checks.productionRejectsTestCasKeys;

if (!coreSecurityOk || (requirePublicReady && !publicReleaseReady)) {
  process.exitCode = 1;
}
