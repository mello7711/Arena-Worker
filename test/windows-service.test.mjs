import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpManager } from '../desktop/mcp-manager.cjs';

const serviceScript = fileURLToPath(new URL('../desktop/windows-mcp-service.cjs', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (cond()) return true; } catch {} await sleep(30); }
  return false;
}

function makeManager(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-win-svc-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const dataDir = path.join(dir, 'data');
  const runtimeDir = path.join(dir, 'root', 'desktop', 'mcp-runtime');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  return new McpManager({ dataDir, runtimeDir, log: () => {} });
}

test('internal token persists to disk and is reused across manager instances', (t) => {
  const a = makeManager(t);
  assert.match(a.internalToken, /^mcp_[0-9a-f]{36}$/);
  assert.equal(fs.readFileSync(a.internalTokenFile, 'utf8').trim(), a.internalToken);
  const b = new McpManager({ dataDir: a.dataDir, runtimeDir: a.runtimeDir, log: () => {} });
  assert.equal(b.internalToken, a.internalToken);
  // 损坏的 key 文件会被重建
  fs.writeFileSync(a.internalTokenFile, 'garbage', 'utf8');
  const c = new McpManager({ dataDir: a.dataDir, runtimeDir: a.runtimeDir, log: () => {} });
  assert.match(c.internalToken, /^mcp_[0-9a-f]{36}$/);
  assert.notEqual(c.internalToken, 'garbage');
});

test('windows service config carries the launch args, stable signature and task name', (t) => {
  const m = makeManager(t);
  const cfg = m._windowsServiceConfig();
  assert.equal(cfg.port, 8765);
  assert.ok(cfg.args.includes('windows-mcp'));
  assert.ok(cfg.args.includes(String(m.internalToken)));
  assert.ok(cfg.args.includes('streamable-http'));
  assert.match(cfg.taskName, /^ArenaWorker-WindowsMCP-[0-9a-f]{8}$/);
  assert.equal(cfg.pidFile, m._windowsServicePidFile());
  const again = m._windowsServiceConfig();
  assert.equal(again.sig, cfg.sig);
  m.settings.windowsPort = 9999;
  assert.notEqual(m._windowsServiceConfig().sig, cfg.sig);
  // 任务名只跟安装根目录走（跨端口/key 稳定）
  assert.equal(m._windowsServiceConfig().taskName, cfg.taskName);
});

test('manager keeps a standalone windows-mcp running when the app stops', (t) => {
  const m = makeManager(t);
  assert.equal(m._keepWindowsOnStop({}), true);
  assert.equal(m._keepWindowsOnStop({ stopWindowsService: true }), false);
  const saved = process.env.ARENA_WINDOWS_MCP_STANDALONE;
  process.env.ARENA_WINDOWS_MCP_STANDALONE = '0';
  try { assert.equal(m._keepWindowsOnStop({}), false); } finally {
    if (saved === undefined) delete process.env.ARENA_WINDOWS_MCP_STANDALONE; else process.env.ARENA_WINDOWS_MCP_STANDALONE = saved;
  }
});

test('discover reuses a running windows-mcp only when the control probe authenticates', async () => {
  const m = Object.assign(Object.create(McpManager.prototype), {
    settings: { windowsPort: 8765 }, _compLog() {},
    _portOpen: async () => false, _windowsControl: async () => { throw new Error('should not be called'); },
  });
  assert.equal(await m._discoverWindowsService(), false);
  let probed = 0;
  m._portOpen = async () => true;
  m._windowsControl = async () => { probed += 1; return { state: 'user' }; };
  assert.equal(await m._discoverWindowsService(), true);
  assert.equal(probed, 1);
  m._windowsControl = async () => { throw new Error('Control service HTTP 401'); };
  assert.equal(await m._discoverWindowsService(), false);
});

test('_pidAlive distinguishes live and dead pids', () => {
  const m = Object.create(McpManager.prototype);
  assert.equal(m._pidAlive(process.pid), true);
  assert.equal(m._pidAlive(0), false);
  assert.equal(m._pidAlive(-5), false);
  assert.equal(m._pidAlive(null), false);
});

test('supervisor respawns windows-mcp after the child exits and records pids', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-supervisor-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const cfgPath = path.join(dir, 'svc.json');
  const logFile = path.join(dir, 'windows-mcp.log');
  const pidFile = path.join(dir, 'svc.pid');
  fs.writeFileSync(cfgPath, JSON.stringify({
    port: 1, runtimeDir: dir, uv: process.execPath,
    args: ['-e', 'setTimeout(function(){process.exit(0)},250)'],
    logFile, pidFile,
  }), 'utf8');
  const sup = spawn(process.execPath, [serviceScript, cfgPath], { stdio: 'ignore', windowsHide: true });
  try {
    assert.ok(await waitFor(() => {
      try { const j = JSON.parse(fs.readFileSync(pidFile, 'utf8')); return j.supervisor === sup.pid && j.child > 0; } catch { return false; }
    }, 4000), 'supervisor should start and write its child pid');
    const first = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(await waitFor(() => {
      try { const j = JSON.parse(fs.readFileSync(pidFile, 'utf8')); return j.supervisor === sup.pid && j.child > 0 && j.child !== first.child; } catch { return false; }
    }, 6000), 'supervisor should respawn the child after it exits');
    assert.match(fs.readFileSync(logFile, 'utf8'), /windows-mcp exited code=0/);
  } finally { try { sup.kill(); } catch {} }
});
