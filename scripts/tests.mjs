import {build} from 'esbuild';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const files = await fs.readdir('tests');
const tsTests = files.filter(f => f.endsWith('.test.ts')).sort().map(f => 'tests/' + f);
const directTests = files.filter(f => f.endsWith('.test.cjs') || f.endsWith('.test.mjs')).sort().map(f => 'tests/' + f);
const syntheticDelivery = 'tests/modpack-delivery.test.ts';
const realNsis = 'tests/real-nsis-update.test.ts';
const options = {outdir: '.test-build', outExtension: {'.js': '.cjs'}, bundle: true, platform: 'node', format: 'cjs', packages: 'external'};

await build({...options, entryPoints: [...tsTests.filter(f => f !== syntheticDelivery), 'tests/installer-worker.ts']});

// This entry uses inert Skyrim-shaped fixture directories. The owner's actual
// Skyrim process must not block its synthetic transaction tests. Scope the
// dependency replacement to this bundle; all process-guard security tests and
// every production build retain the real Windows process provider.
const windows = path.resolve('src/main/windows.ts');
await build({
  ...options,
  entryPoints: [syntheticDelivery],
  plugins: [
    {
      name: 'synthetic-delivery-process',
      setup(builder) {
        builder.onResolve({filter: /windows$/}, args =>
          args.namespace === 'synthetic-process' ? undefined : {path: windows, namespace: 'synthetic-process'}
        );
        builder.onLoad({filter: /.*/, namespace: 'synthetic-process'}, () => ({
          contents: 'export * from ' + JSON.stringify(windows) + '; export const gameRunning=async()=>false;',
          resolveDir: path.dirname(windows),
        }));
      },
    },
  ],
});

// Run heavy disposable NSIS upgrade test isolated first to avoid disk I/O contention,
// unless FROSTVEIL_SKIP_NSIS_TEST=1 is explicitly set for quick focused dev loops.
if (process.env.FROSTVEIL_SKIP_NSIS_TEST !== '1' && tsTests.includes(realNsis)) {
  const nsisRun = spawnSync(process.execPath, ['--test', '.test-build/real-nsis-update.test.cjs'], {stdio: 'inherit'});
  if ((nsisRun.status ?? 1) !== 0) process.exit(nsisRun.status ?? 1);
}

const fastBuilt = tsTests
  .filter(f => f !== realNsis)
  .map(f => '.test-build/' + f.slice(6).replace(/\.ts$/, '.cjs'));
const result = spawnSync(process.execPath, ['--test', ...fastBuilt, ...directTests], {stdio: 'inherit'});
process.exit(result.status ?? 1);
