// Arena Worker — windows-mcp 独立常驻守护进程（supervisor）。
// 由登录计划任务（见 mcp-manager._registerWindowsTask）或 App 以 detached 方式拉起，与 App 生命周期解耦：
// App 关闭不影响 8765；windows-mcp 挂了 1.5 秒后自动重新拉起（6~18 秒内恢复可用）。
// 用法: node windows-mcp-service.cjs <config.json>
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const cfgPath = process.argv[2];
if (!cfgPath) { console.error('usage: windows-mcp-service.cjs <config.json>'); process.exit(2); }
let cfg;
try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) { console.error('config read failed: ' + e.message); process.exit(2); }

const logFile = cfg.logFile || path.join(path.dirname(cfgPath), 'windows-mcp.log');
const pidFile = cfg.pidFile || path.join(path.dirname(cfgPath), 'windows-mcp-service.pid');
function log(msg) { try { fs.appendFileSync(logFile, new Date().toISOString() + ' [service] ' + msg + '\n'); } catch {} }
function writePid(childPid) {
  try { fs.writeFileSync(pidFile, JSON.stringify({ supervisor: process.pid, child: childPid || 0, port: cfg.port, updatedAt: Date.now() })); } catch {}
}
function portOpen(port) {
  return new Promise((res) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); res(true); });
    s.on('error', () => res(false));
    s.setTimeout(400, () => { s.destroy(); res(false); });
  });
}

let child = null, stopping = false, restartTimer = null, rapidFails = 0, lastSpawnAt = 0;
function scheduleRestart(delay = 1500) {
  if (stopping || restartTimer) return;
  restartTimer = setTimeout(() => { restartTimer = null; spawnChild(); }, delay);
}
async function spawnChild() {
  if (stopping || child) return;
  if (!fs.existsSync(cfgPath)) { log('config removed (uninstalled); supervisor exiting'); setTimeout(() => process.exit(0), 200); return; }
  // 端口已被占用（已有实例/上一轮残留）：不再叠加新实例，等端口释放后再拉起，避免刷屏死循环
  if (await portOpen(cfg.port)) { log('port ' + cfg.port + ' already in use; waiting 5s'); writePid(0); scheduleRestart(5000); return; }
  if (stopping || child) return;
  let out = 'ignore';
  try { out = fs.openSync(logFile, 'a'); } catch {}
  const env = {
    ...process.env,
    PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
    UV_PYTHON_INSTALL_DIR: path.join(cfg.runtimeDir, 'python'),
    UV_TOOL_DIR: path.join(cfg.runtimeDir, 'tools'),
    UV_TOOL_BIN_DIR: path.join(cfg.runtimeDir, 'bin'),
    UV_CACHE_DIR: path.join(cfg.runtimeDir, 'cache'),
  };
  try {
    child = spawn(cfg.uv, cfg.args, { cwd: cfg.runtimeDir, env, windowsHide: true, stdio: ['ignore', out, out] });
  } catch (e) {
    log('spawn failed: ' + String((e && e.message) || e));
    child = null; scheduleRestart(); return;
  }
  lastSpawnAt = Date.now();
  log('started windows-mcp pid=' + child.pid + ' port=' + cfg.port);
  writePid(child.pid);
  child.on('exit', (code, signal) => {
    log('windows-mcp exited code=' + code + ' signal=' + (signal || ''));
    child = null; writePid(0);
    const uptime = Date.now() - (lastSpawnAt || 0);
    rapidFails = uptime < 15000 ? rapidFails + 1 : 0;
    if (rapidFails >= 6) { log('windows-mcp failed ' + rapidFails + ' rapid starts in a row; supervisor giving up (fix the cause, then restart the service)'); setTimeout(() => process.exit(1), 200); return; }
    if (!stopping) scheduleRestart();
  });
  child.on('error', (err) => { log('windows-mcp error: ' + String((err && err.message) || err)); });
}
function shutdown() {
  if (stopping) return;
  stopping = true;
  try { if (restartTimer) clearTimeout(restartTimer); } catch {}
  try { if (child) child.kill(); } catch {}
  setTimeout(() => process.exit(0), 400);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

log('supervisor started pid=' + process.pid + ' cfg=' + cfgPath);
writePid(0);
spawnChild();
