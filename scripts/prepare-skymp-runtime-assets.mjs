// Offline local candidate preparation for recipe 1.0.21 folding the 4 required
// SkyMP runtime files (2 DirectXTK spritefonts + 2 Papyrus scripts) into the
// real player-bootstrap modpack pipeline. Never uploads to R2 or mutates the
// live graphicsSourcePin until explicit publication.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';

process.chdir(path.resolve(import.meta.dirname, '..'));
const out = path.resolve('.local/skymp-runtime-assets/delivery');
await fs.mkdir(out, {recursive: true});

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ident = bytes => ({size: bytes.length, sha256: hash(bytes)});

const baselinePath = '.local/gui-motion/delivery/source-repair-plan.json';
const baselineBytes = await fs.readFile(baselinePath);
assert.equal(
  hash(baselineBytes),
  '869d042275926fb13f14c44d08523572b5d0d77a35ac90ef35087370822f538c',
  'Baseline 1.0.20 source-repair-plan hash mismatch',
);
const baseline = JSON.parse(baselineBytes);
assert.equal(baseline.version, '1.0.20');
assert.equal(baseline.files.length, 649);

const requiredAssets = [
  {
    path: 'Data/Platform/Fonts/DIN-Pro-bold.spritefont',
    size: 338632,
    sha256: '9ae7d8e73cabca50bf551c015a0d1a8734526e37ba03a84eb7ac2aebad22a955',
  },
  {
    path: 'Data/Platform/Fonts/Tavern.spritefont',
    size: 783432,
    sha256: 'ee26c7eee866f919906d7138bd5b789bc9393140f112b8b3edd083f76e64fcdd',
  },
  {
    path: 'Data/Scripts/TESModPlatform.pex',
    size: 2530,
    sha256: 'fc02e76eb66788204908b7adda93aebcd447661ad7589c01ca2dc08e3d863137',
  },
  {
    path: 'Data/Scripts/MpClientPlugin.pex',
    size: 1305,
    sha256: '76f9d52dd588185a7b951b22e6e2bcadbd8dd7af2acb2b8ec2dd01bcdc7531d8',
  },
];

const stageRoot = path.join(out, 'stage');
await fs.rm(stageRoot, {recursive: true, force: true});
await fs.mkdir(stageRoot, {recursive: true});

for (const asset of requiredAssets) {
  assert.ok(
    !baseline.files.some(f => f.path.toLowerCase() === asset.path.toLowerCase()),
    'Asset already present in baseline: ' + asset.path,
  );
  const srcFile = path.resolve('../skymp/build/dist/client', ...asset.path.split('/'));
  const bytes = await fs.readFile(srcFile);
  assert.deepEqual(ident(bytes), {size: asset.size, sha256: asset.sha256}, 'Source hash mismatch: ' + asset.path);
  const dest = path.join(stageRoot, ...asset.path.split('/'));
  await fs.mkdir(path.dirname(dest), {recursive: true});
  await fs.writeFile(dest, bytes);
}

const zipName = 'Frostveil-skymp-runtime-assets.zip';
const zipPath = path.join(out, zipName);
await fs.rm(zipPath, {force: true});
execFileSync('tar.exe', ['-acf', zipPath, 'Data'], {cwd: stageRoot, windowsHide: true});
const archive = {path: zipPath, name: zipName, ...ident(await fs.readFile(zipPath))};
archive.url = 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/sources/' + archive.sha256 + '.zip';

const recipe = structuredClone(baseline);
recipe.version = '1.0.21';
recipe.minimumLauncherVersion = '0.1.31';
if (recipe.bootstrap && typeof recipe.bootstrap.files === 'number') {
  recipe.bootstrap.files += requiredAssets.length;
}
for (const asset of requiredAssets) {
  recipe.files.push({
    path: asset.path,
    size: asset.size,
    sha256: asset.sha256,
    source: {
      archiveName: zipName,
      archiveSize: archive.size,
      archiveSha256: archive.sha256,
      downloadUrl: archive.url,
      member: asset.path,
    },
  });
}

assert.equal(recipe.files.length, 653);
assert.deepEqual(recipe.files.slice(0, 649), baseline.files);

const recipeBytes = Buffer.from(JSON.stringify(recipe, null, 2) + '\n');
const pin = {
  ...ident(recipeBytes),
  url: 'https://pub-276cbfc24fc84b30bbef7eaa4f57067c.r2.dev/frostveil-graphics-source-repair-' + hash(recipeBytes) + '.json',
};

await fs.writeFile(path.join(out, 'source-repair-plan.json'), recipeBytes);
await fs.writeFile(path.join(out, 'source-repair-pin.json'), JSON.stringify(pin, null, 2) + '\n');
const candidate = {
  status: 'LOCAL_CANDIDATE_ONLY_NOT_UPLOADED_OR_PUBLISHED',
  launcherVersion: '0.1.31',
  recipeVersion: recipe.version,
  baselineVersion: baseline.version,
  totalTargets: recipe.files.length,
  unchangedTargets: baseline.files.length,
  addedAssets: requiredAssets,
  archive,
  recipe: pin,
  installedGameWrites: 0,
  serverWrites: 0,
  livePinModified: false,
};
await fs.writeFile(path.join(out, 'candidate.json'), JSON.stringify(candidate, null, 2) + '\n');
console.log(JSON.stringify(candidate, null, 2));
