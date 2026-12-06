import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {clampWindowBounds} from '../src/main/window-state';

test('clampWindowBounds centers defaults on primary display when unsaved', () => {
  const bounds = clampWindowBounds(undefined, [{x: 0, y: 0, width: 1920, height: 1080}]);
  assert.equal(bounds.width, 1180);
  assert.equal(bounds.height, 720);
  assert.equal(bounds.x, 370);
  assert.equal(bounds.y, 180);
  assert.equal(bounds.maximized, false);
});

test('clampWindowBounds recovers window onto primary monitor after secondary display disconnect', () => {
  const savedOnSecondMonitor = {x: 2400, y: 200, width: 1400, height: 900, maximized: false};
  const singlePrimary = [{x: 0, y: 0, width: 1366, height: 768}];
  const clamped = clampWindowBounds(savedOnSecondMonitor, singlePrimary);
  assert.ok(clamped.x >= 0 && clamped.x + clamped.width <= 1366);
  assert.ok(clamped.y >= 0 && clamped.y + clamped.height <= 768);
  assert.equal(clamped.width, 1366);
  assert.equal(clamped.height, 768);
});

test('clampWindowBounds preserves position on connected secondary display', () => {
  const displays = [
    {x: 0, y: 0, width: 1920, height: 1080},
    {x: 1920, y: 0, width: 2560, height: 1440},
  ];
  const saved = {x: 2100, y: 120, width: 1280, height: 800, maximized: true};
  const clamped = clampWindowBounds(saved, displays);
  assert.deepEqual(clamped, saved);
});

test('installer.nsh cleans up optional Start-with-Windows Run registry values on full uninstall', async () => {
  const nsh = await fs.readFile(path.resolve('build/installer.nsh'), 'utf8');
  assert.match(nsh, /DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run"/);
  assert.match(nsh, /\$\{ifNot\} \$\{isUpdated\}/);
});
