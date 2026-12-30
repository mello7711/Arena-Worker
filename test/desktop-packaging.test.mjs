import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ps = fs.readFileSync(path.join(repo, 'bin/package-arena-worker.ps1'), 'utf8');
const block = ps.match(/\$DesktopFiles\s*=\s*@\(([\s\S]*?)\)/);
const whitelist = new Set([...(block ? block[1] : '').matchAll(/'([^']+)'/g)].map((m) => m[1]));

test('every desktop .cjs required by another desktop .cjs is listed in the packaging whitelist', () => {
  assert.ok(whitelist.size > 10, 'failed to parse $DesktopFiles from package-arena-worker.ps1');
  const required = new Set();
  for (const f of fs.readdirSync(path.join(repo, 'desktop')).filter((x) => x.endsWith('.cjs'))) {
    const src = fs.readFileSync(path.join(repo, 'desktop', f), 'utf8');
    for (const m of src.matchAll(/require\(['"]\.\/([^'"]+)['"]\)/g)) required.add(m[1]);
  }
  for (const name of required) {
    assert.ok(whitelist.has(name), name + ' is required at runtime but missing from $DesktopFiles (packaged app would crash on startup)');
    assert.ok(fs.existsSync(path.join(repo, 'desktop', name)), name + ' required but missing on disk');
  }
});

test('every whitelisted desktop file exists in desktop/', () => {
  for (const name of whitelist) {
    assert.ok(fs.existsSync(path.join(repo, 'desktop', name)), 'whitelisted desktop file missing: ' + name);
  }
});

test('installer sources: version is injected at build time and the DPI manifest is wired', () => {
  const setup = fs.readFileSync(path.join(repo, 'bin/Setup.cs'), 'utf8');
  assert.ok(!/AssemblyVersion\(/.test(setup), 'Setup.cs must not hardcode AssemblyVersion (package-arena-installer.ps1 injects it from -Version)');
  // The compact installer owns scaling explicitly; combining it with automatic
  // DPI scaling doubles dimensions on high-DPI screens.
  assert.match(setup, /AutoScaleMode\.None/);
  assert.match(setup, /screen\.DpiX\s*\/\s*96F/);
  assert.match(setup, /CompactControls\(f,uiScale\)/);
  const manifest = fs.readFileSync(path.join(repo, 'bin/Setup.manifest'), 'utf8');
  assert.match(manifest, /<dpiAware[^>]*>true<\/dpiAware>/);
  const inst = fs.readFileSync(path.join(repo, 'bin/package-arena-installer.ps1'), 'utf8');
  assert.match(inst, /\/win32manifest:/);
  assert.match(inst, /AssemblyFileVersion/);
  assert.match(inst, /AssemblyInformationalVersion/);
});

test('tray background wiring stays in desktop/main.cjs', () => {
  const main = fs.readFileSync(path.join(repo, 'desktop/main.cjs'), 'utf8');
  for (const marker of ['function createTray(', 'close to tray', "process.argv.includes('--hidden')", 'tray.setContextMenu', 'AUTOSTART_REG_KEY', '--hidden']) {
    assert.ok(main.includes(marker), 'missing tray wiring marker: ' + marker);
  }
});
