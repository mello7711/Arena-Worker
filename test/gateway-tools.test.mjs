import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpManager } from '../desktop/mcp-manager.cjs';

// 网关自有工具实现均为 this-free，直接走 prototype 调用即可单测（_callGatewayTool 是 async）
const call = (name, args) => McpManager.prototype._callGatewayTool.call(null, name, args);
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gw-tools-'));

test('file_replace counts, validates expectCount, strips BOM and writes UTF-8 without BOM', async () => {
  const dir = tmpDir();
  const f = path.join(dir, 'a.txt');
  fs.writeFileSync(f, '\uFEFFalpha one\nalpha two\nbeta\n', 'utf8');
  const r1 = JSON.parse(await call('file_replace', { path: f, old: 'alpha', new: 'delta', expectCount: 2 }));
  assert.equal(r1.ok, true);
  assert.equal(r1.replaced, 2);
  assert.equal(r1.bomRemoved, true);
  const after = fs.readFileSync(f, 'utf8');
  assert.equal(after.startsWith('delta one'), true, 'BOM must be gone');
  assert.equal(after.includes('alpha'), false);
  assert.equal(after.includes('delta two'), true);
  // 幂等：再跑一遍同样的替换 → already-applied，不报错
  const r2 = JSON.parse(await call('file_replace', { path: f, old: 'alpha', new: 'delta' }));
  assert.equal(r2.alreadyApplied, true);
  assert.equal(r2.replaced, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('file_replace refuses to write on zero hits or expectCount mismatch', async () => {
  const dir = tmpDir();
  const f = path.join(dir, 'b.txt');
  const original = 'keep me\n';
  fs.writeFileSync(f, original, 'utf8');
  await assert.rejects(() => call('file_replace', { path: f, old: 'not-there', new: 'x' }), /0 次/);
  await assert.rejects(() => call('file_replace', { path: f, old: 'keep', new: 'x', expectCount: 5 }), /不符/);
  assert.equal(fs.readFileSync(f, 'utf8'), original, 'file must stay untouched');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('log_tail returns the last N lines and expands environment variables', async () => {
  const dir = tmpDir();
  const f = path.join(dir, 'app.log');
  fs.writeFileSync(f, Array.from({ length: 10 }, (_, i) => 'line ' + (i + 1)).join('\n') + '\n', 'utf8');
  const r = JSON.parse(await call('log_tail', { path: f, lines: 3 }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.lines, ['line 8', 'line 9', 'line 10']);
  assert.equal(r.returned, 3);
  // %TEMP% 形态的路径要能展开：展开后指向不存在的文件 → ok:false 而不是原样字符串命中
  const viaEnv = JSON.parse(await call('log_tail', { path: '%TEMP%\\gw-tools-does-not-exist.log', lines: 1 }));
  assert.equal(viaEnv.ok, false);
  assert.doesNotMatch(viaEnv.error || '', /%TEMP%/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('process_list filters by name substring and caps the limit', { skip: process.platform !== 'win32' }, async () => {
  const r = JSON.parse(await call('process_list', { filter: 'svchost', limit: 5 }));
  assert.equal(r.ok, true);
  assert.ok(r.returned >= 1, 'svchost always runs on Windows');
  for (const p of r.processes) {
    assert.ok(Number.isFinite(p.pid));
    assert.match(p.name, /svchost/i);
  }
  const none = JSON.parse(await call('process_list', { filter: 'no-such-process-arena-xyz' }));
  assert.equal(none.ok, true);
  assert.equal(none.returned, 0);
});

test('unknown gateway tool is rejected cleanly', async () => {
  await assert.rejects(() => call('file_rplace', {}), /unknown gateway tool/);
});
