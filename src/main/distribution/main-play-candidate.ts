import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {noLinks, safeFile} from '../files';
import {authenticateRuntimeCohort} from '../runtime/policy';
import {assetName} from '../modpack/schema';
import {authenticateRelease, productionSource} from './policy';

const MAX_METADATA_BYTES = 6 * 1024 * 1024;
const MAX_ASSET_BYTES = 32 * 1024 * 1024;

/** Read from an already selected Main-process root without creating storage. */
async function readCandidateFile(root: string, name: string, limit: number): Promise<Buffer> {
  const file = await safeFile(root, name);
  const handle = await fs.open(file, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > limit) {
      throw Error('Candidate file type, links or size limit rejected');
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for (;;) {
      const chunk = Buffer.alloc(Math.min(65536, limit + 1 - length));
      const {bytesRead} = await handle.read(chunk, 0, chunk.length, length);
      if (!bytesRead) break;
      length += bytesRead;
      if (length > limit) throw Error('Candidate file grew beyond limit');
      chunks.push(chunk.subarray(0, bytesRead));
    }
    await noLinks(file);
    const after = await handle.stat();
    const current = await fs.stat(await safeFile(root, name));
    if (length !== before.size || after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs || after.nlink !== 1 ||
        current.nlink !== 1 || current.dev !== before.dev || current.ino !== before.ino ||
        current.size !== before.size || current.mtimeMs !== before.mtimeMs) {
      throw Error('Candidate file identity changed while reading');
    }
    return Buffer.concat(chunks, length);
  } finally {
    await handle.close();
  }
}

/**
 * Main chooses the private candidate directory. The renderer never supplies it.
 * Local release metadata retains the signed release/package identity checks.
 */
export async function loadMainPlayCandidate(root: string) {
  if (!path.isAbsolute(root)) throw Error('Candidate root must be absolute');
  await noLinks(root);
  if (!(await fs.stat(root)).isDirectory()) throw Error('Candidate root must be a directory');
  const [runtimeBytes, packBytes, releaseBytes] = await Promise.all([
    readCandidateFile(root, 'main-play-7777.runtime.json', MAX_METADATA_BYTES),
    readCandidateFile(root, 'main-play-7777.pack.json', MAX_METADATA_BYTES),
    readCandidateFile(root, 'main-play-7777.release.json', MAX_METADATA_BYTES),
  ]);
  // Reparse retained bytes for each validation so callers cannot mutate authority.
  function authenticate() {
    const runtime = authenticateRuntimeCohort(JSON.parse(runtimeBytes.toString('utf8')));
    const bundle = authenticateRelease(
      JSON.parse(packBytes.toString('utf8')),
      productionSource,
      JSON.parse(releaseBytes.toString('utf8')),
    );
    if (runtime.runtime !== bundle.manifest.requiredSkyrimRuntime) {
      throw Error('Candidate runtime and pack identity differ');
    }
    return {runtime, bundle};
  }
  const {runtime, bundle} = authenticate();
  const assets = new Map(bundle.packages.map(asset => [asset.assetName, {
    size: asset.size,
    sha256: asset.sha256,
  }]));

  async function readAsset(name: string): Promise<Buffer> {
    assetName(name);
    const expected = assets.get(name);
    if (!expected) throw Error('Asset is absent from the authenticated candidate');
    authenticate();
    const bytes = await readCandidateFile(root, 'main-play-7777.asset-' + name, MAX_ASSET_BYTES);
    if (bytes.length !== expected.size ||
        createHash('sha256').update(bytes).digest('hex') !== expected.sha256) {
      throw Error('Candidate asset size or hash differs from signed identity');
    }
    authenticate();
    return bytes;
  }

  return {runtime, bundle, readAsset};
}
