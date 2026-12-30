import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { McpManager } from '../desktop/mcp-manager.cjs';

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', r));
const close = (s) => new Promise((r) => { s.close(r); s.closeAllConnections && s.closeAllConnections(); });

async function fixture(t, { backendTools = [] } = {}) {
  const backend = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (body.method === 'initialize') {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-windows' } } }));
      return;
    }
    if (body.method === 'tools/list') { res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: backendTools } })); return; }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
  });
  await listen(backend);
  const manager = Object.assign(Object.create(McpManager.prototype), {
    settings: { windowsPort: backend.address().port, gatewayPort: 18800, tunnelMode: 'cf' },
    gatewayReady: true, windowsReady: true, extReady: false, extInfo: null, extBrowser: null, extSocket: null,
    _extPending: new Map(), internalToken: 'tok', wantRunning: true, controlSession: { owner: null },
    _comp: { gateway: { state: 'ready', streak: 0, error: '' }, windows: { state: 'ready', streak: 0, error: '' } },
    _gatewayGen: 2, _gatewayUpSince: '2026-01-01T00:00:00.000Z', _gwInflight: 0,
    _authRecord: () => ({ dirMode: 'all', authDuration: 'long' }),
    _authorizeTool: async () => ({ ok: true }), _audit: () => {}, log: () => {}, gatewayLog: () => {},
  });
  const gateway = http.createServer((req, res) => manager._handleGateway(req, res));
  await listen(gateway);
  t.after(async () => { try { clearInterval(manager._controlPoll); } catch {} await close(gateway); await close(backend); });
  const rpc = async (method, params = {}) => {
    const r = await fetch(`http://127.0.0.1:${gateway.address().port}/windows/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await r.text();
    const m = text.match(/^data:\s*(\{.*\})\s*$/m);
    return { status: r.status, json: m ? JSON.parse(m[1]) : JSON.parse(text) };
  };
  return { rpc, manager };
}

test('tools/list merges the gateway tools into the backend tool list', async (t) => {
  const { rpc } = await fixture(t, { backendTools: [{ name: 'Click', inputSchema: { type: 'object' } }] });
  const { status, json } = await rpc('tools/list');
  assert.equal(status, 200);
  const names = json.result.tools.map((x) => x.name);
  for (const n of ['Click', 'file_replace', 'process_list', 'log_tail', 'gateway_status']) {
    assert.ok(names.includes(n), n + ' missing from merged tools/list');
  }
});

test('initialize advertises MCP resources capability alongside backend capabilities', async (t) => {
  const { rpc } = await fixture(t);
  const { json } = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
  assert.ok(json.result.capabilities.tools, 'backend capabilities preserved');
  assert.equal(json.result.capabilities.resources.listChanged, false);
});

test('resources list/read expose pelican and harvest run status via injected providers', async (t) => {
  const { rpc, manager } = await fixture(t);
  manager.statusProviders = {
    pelican: async () => ({ ok: true, running: true, done: 3 }),
    harvest: async () => ({ ok: true, running: false, done: 1 }),
  };
  const list = await rpc('resources/list');
  assert.deepEqual(list.json.result.resources.map((r) => r.uri), ['arena://pelican/status', 'arena://harvest/status']);
  const read = await rpc('resources/read', { uri: 'arena://pelican/status' });
  assert.equal(read.json.result.contents[0].mimeType, 'application/json');
  assert.deepEqual(JSON.parse(read.json.result.contents[0].text), { ok: true, running: true, done: 3 });
  const bad = await rpc('resources/read', { uri: 'arena://nope' });
  assert.equal(bad.json.error.code, -32602);
  // 没有 provider 时返回错误信息文本而不是崩溃
  manager.statusProviders = null;
  const missing = await rpc('resources/read', { uri: 'arena://harvest/status' });
  assert.match(missing.json.result.contents[0].text, /未接入 harvest 状态提供器/);
});

test('gateway_status reports generation, in-flight connections, ext chain and components', async () => {
  const fake = Object.assign(Object.create(McpManager.prototype), {
    _comp: { gateway: { state: 'ready', streak: 0, error: '' }, windows: { state: 'ready', streak: 0, error: '' } },
    settings: { gatewayPort: 18800, windowsPort: 8765, tunnelMode: 'cf' },
    gatewayReady: true, windowsReady: true, extReady: true, extInfo: 'chrome/18', extBrowser: 'chrome', extSocket: {},
    _extPending: new Map([['r1', {}]]), _gatewayGen: 3, _gatewayUpSince: '2026-01-01T00:00:00.000Z', _gwInflight: 2,
    controlSession: { owner: 'browser' }, wantRunning: true, windows: null,
    publicUrl: 'https://x.trycloudflare.com', _committedUrl: () => 'https://x.trycloudflare.com',
    _windowsStandaloneEnabled: () => true, _windowsServicePid: () => ({ supervisor: 111, child: 222 }),
  });
  const r = JSON.parse(await McpManager.prototype._callGatewayTool.call(fake, 'gateway_status', {}));
  assert.equal(r.ok, true);
  assert.equal(r.gateway.generation, 3);
  assert.equal(r.connections.inflightHttp, 2);
  assert.equal(r.connections.controlOwner, 'browser');
  assert.equal(r.browser.extReady, true);
  assert.equal(r.browser.pendingExt, 1);
  assert.equal(r.windows.standalone, true);
  assert.equal(r.windows.supervisorPid, 111);
  assert.equal(r.tunnel.publicUrl, 'https://x.trycloudflare.com');
  assert.equal(r.components.gateway.state, 'ready');
});
