import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRotatingLog, rotateFiles } from '../desktop/rotating-log.cjs';
import { McpManager } from '../desktop/mcp-manager.cjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-rotlog-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

test('rotating log rotates at the byte cap and keeps at most maxFiles backups', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'logs', 'app.log');
  const write = createRotatingLog(file, { maxBytes: 1024, maxFiles: 3 });
  const line = 'x'.repeat(300);
  for (let i = 0; i < 12; i++) write(i + ' ' + line);
  assert.ok(fs.existsSync(file), 'current log exists');
  assert.ok(fs.statSync(file).size <= 1024, 'current log respects cap, got ' + fs.statSync(file).size);
  for (let i = 1; i <= 3; i++) assert.ok(fs.existsSync(file + '.' + i), 'backup ' + i + ' exists');
  assert.equal(fs.existsSync(file + '.4'), false, 'no backup beyond maxFiles');
  assert.match(fs.readFileSync(file + '.3', 'utf8'), /^0 /, 'oldest backup keeps the first line');
  const current = fs.readFileSync(file, 'utf8');
  assert.match(current, /^9 /, 'current log starts at the newest unrotated line');
  assert.match(current, /\n11 /, 'current log holds the newest line');
});

test('rotateFiles renames the active file and shifts backups', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'g.log');
  fs.writeFileSync(file, 'a\n'); fs.writeFileSync(file + '.1', 'old1\n');
  rotateFiles(file, 2);
  assert.equal(fs.readFileSync(file + '.2', 'utf8'), 'old1\n');
  assert.equal(fs.readFileSync(file + '.1', 'utf8'), 'a\n');
  assert.equal(fs.existsSync(file), false);
});

test('gateway request lines land in logs/gateway.log with method, status and tool name', async (t) => {
  const dir = tmp(t);
  const manager = Object.assign(Object.create(McpManager.prototype), {
    settings: { windowsPort: 1, gatewayPort: 0 },
    windowsReady: true, extReady: true, internalToken: 't',
    gatewayLog: createRotatingLog(path.join(dir, 'logs', 'gateway.log'), { maxBytes: 5 * 1024 * 1024, maxFiles: 5 }),
    _authRecord: () => ({ dirMode: 'all', authDuration: 'long' }),
    _authorizeTool: async () => ({ ok: true }),
    _audit: () => {},
    _callBrowserTool: async () => 'ok',
    log: () => {},
    _sendSse: (res, obj) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: ' + JSON.stringify(obj) + '\n\n'); },
    controlSession: { owner: null, epoch: 0, acquire: async () => () => {}, release: async () => {} },
  });
  const gateway = http.createServer((req, res) => manager._handleGateway(req, res));
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  t.after(() => { try { clearInterval(manager._controlPoll); } catch {} return new Promise((r) => { gateway.close(r); gateway.closeAllConnections && gateway.closeAllConnections(); }); });
  const port = gateway.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/browser/mcp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_read', arguments: {} } }),
  });
  assert.equal(res.status, 200);
  await res.text();
  const file = path.join(dir, 'logs', 'gateway.log');
  let text = '';
  for (let i = 0; i < 40 && !/tools\/call/.test(text); i++) { await sleep(25); try { text = fs.readFileSync(file, 'utf8'); } catch {} }
  assert.match(text, /POST \/browser\/mcp -> 200 tool=browser_read \d+ms/);
});
