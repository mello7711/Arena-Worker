// 扩展桥接 MCP：通过 ws://127.0.0.1:8768 与本机浏览器扩展（Arena MCP Bridge）通信，
// 暴露 Playwright MCP 风格的浏览器工具，操作用户已登录的真实 Edge/Chrome 标签页和标签组。
// 协议沿用旧项目 bridge/extension：{id, action, cmd} -> {id, ok, data, error}。
const http = require('node:http');
const crypto = require('node:crypto');
const net = require('node:net');

const PORT = Number(process.env.ARENA_EXT_MCP_PORT || 8771);
const WS_PORT = 8768;
const WS_HOST = '127.0.0.1';

let extSocket = null;
let extReady = false;
let extInfo = null;
let seq = 0;
const pending = new Map();
const rawSockets = new Set();

function wsSendText(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  let header;
  if (payload.length < 126) { header = Buffer.from([0x81, payload.length]); }
  else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
  socket.write(Buffer.concat([header, payload]));
}
function sendExt(action, cmd = {}, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!extSocket || extSocket.destroyed) return reject(new Error('browser extension not connected'));
    const id = 'r' + (++seq);
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('extension timeout: ' + action)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try { wsSendText(extSocket, JSON.stringify({ id, action, cmd })); }
    catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
  });
}

// 极简 WebSocket 服务端（只处理回环扩展的握手与文本帧）
function startWsServer() {
  const srv = http.createServer();
  srv.on('upgrade', (req, socket) => {
    if (req.headers['sec-websocket-key'] !== undefined && req.url === '/') {
      const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      rawSockets.add(socket);
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) return;
          const mask = masked ? buf.subarray(off, off + 4) : null;
          let payload = buf.subarray(off + maskLen, off + maskLen + len);
          if (masked) { payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]; }
          buf = buf.subarray(off + maskLen + len);
          if (opcode === 0x8) { socket.destroy(); return; }
          if (opcode !== 0x1) continue;
          let msg; try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
          if (msg.t === 'hello') {
            extSocket = socket; extReady = true; extInfo = msg.agent || 'browser';
            for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error('扩展重连，请求已取消')); }
            pending.clear();
            continue;
          }
          const p = pending.get(msg.id);
          if (p) { pending.delete(msg.id); clearTimeout(p.timer); if (msg.ok) p.resolve(msg.data); else p.reject(new Error(msg.error || '扩展执行失败')); }
        }
      });
      socket.on('close', () => {
        rawSockets.delete(socket);
        if (extSocket === socket) { extSocket = null; extReady = false; extInfo = null; }
        for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error('扩展已断开')); }
        pending.clear();
      });
    } else { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); }
  });
  srv.listen(WS_PORT, WS_HOST, () => console.log('[ext-mcp] ws bridge on ws://' + WS_HOST + ':' + WS_PORT));
}

function ok(id, content, extra = {}) {
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: content }], ...extra } };
}
function fail(id, message) { return { jsonrpc: '2.0', id, error: { code: -32000, message: String(message) } }; }

const TOOLS = [
  { name: 'browser_status', description: '查看浏览器扩展连接状态', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_tabs', description: '列出/新建/关闭/分组我真实浏览器里的标签页。action: list | new | close | group。new 新开标签并自动加入 Arena 标签组；group 把 tabIds 分组，可传 name/color', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'new', 'close', 'group'] }, url: { type: 'string' }, tabId: { type: 'number' }, tabIds: { type: 'array', items: { type: 'number' } }, name: { type: 'string' }, color: { type: 'string' } } } },
  { name: 'browser_navigate', description: '在我已登录的真实浏览器打开指定 URL：带 tabId 在该标签打开，不带则新开标签并自动加入 Arena 标签组', inputSchema: { type: 'object', properties: { url: { type: 'string' }, tabId: { type: 'number' } }, required: ['url'] } },
  { name: 'browser_click', description: '按 CSS 选择器或 text=文案点击页面元素', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string' } }, required: ['selector'] } },
  { name: 'browser_type', description: '向输入框输入文本', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string' }, text: { type: 'string' } }, required: ['selector', 'text'] } },
  { name: 'browser_press_key', description: '在当前焦点元素上按键', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, key: { type: 'string' } }, required: ['key'] } },
  { name: 'browser_scroll', description: '滚动页面', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, pixels: { type: 'number' } } } },
  { name: 'browser_read', description: '读取页面正文文本', inputSchema: { type: 'object', properties: { tabId: { type: 'number' } } } },
  { name: 'browser_evaluate', description: '在页面 MAIN 世界执行 JS 并返回结果', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, expression: { type: 'string' } }, required: ['expression'] } },
  { name: 'browser_take_screenshot', description: '截取标签页 PNG 截图，返回 base64 文本', inputSchema: { type: 'object', properties: { tabId: { type: 'number' } } } },
];

async function callTool(name, a = {}) {
  if (name === 'browser_status') return 'extReady=' + extReady + ' agent=' + (extInfo || 'none') + ' ws=ws://' + WS_HOST + ':' + WS_PORT;
  if (name === 'browser_tabs') {
    const action = a.action || 'list';
    if (action === 'list') {
      const tabs = await sendExt('tabs.list');
      return '### Result\n' + (tabs || []).map((t, i) => `- ${i}: ${t.title || '(untitled)'} (${t.url})${t.active ? ' [active]' : ''} tabId=${t.tabId}`).join('\n');
    }
    if (action === 'new') {
      const r = await sendExt('tabs.new', { url: a.url || 'about:blank' }, 45000);
      return '### Result\n- created tabId=' + r.tabId + ' ' + (a.url || 'about:blank');
    }
    if (action === 'close') { await sendExt('tabs.close', { tabId: Number(a.tabId) }); return '### Result\n- closed tabId=' + a.tabId; }
    if (action === 'group') {
      const r = await sendExt('tabs.group', { tabIds: a.tabIds || [Number(a.tabId)], name: a.name || 'Arena Worker' });
      if (a.color) { try { await sendExt('eval', { tabId: Number((a.tabIds || [a.tabId])[0]), selector: '' }); } catch {} }
      return '### Result\n- groupId=' + r.groupId + ' name=' + (a.name || 'Arena Worker');
    }
    throw new Error('bad tabs action: ' + action);
  }
  if (name === 'browser_navigate') {
    let tabId = a.tabId;
    if (!tabId) {
      const tabs = await sendExt('tabs.list');
      const cur = (tabs || []).find(t => t.active) || (tabs || [])[0];
      if (cur) tabId = cur.tabId;
      else { const created = await sendExt('tabs.new', { url: a.url }, 45000); return '### Page\n- Opened ' + a.url + ' in new tab ' + created.tabId; }
    }
    await sendExt('navigate', { tabId: Number(tabId), url: a.url }, 45000);
    const text = await sendExt('read', { tabId: Number(tabId) }).catch(() => '');
    return '### Page\n- URL: ' + a.url + '\n- tabId: ' + tabId + '\n### Text\n' + String(text || '').slice(0, 4000);
  }
  if (name === 'browser_click') return '### Ran\n' + await sendExt('act', { action: 'click', tabId: a.tabId, selector: a.selector });
  if (name === 'browser_type') return '### Ran\n' + await sendExt('act', { action: 'type', tabId: a.tabId, selector: a.selector, text: a.text });
  if (name === 'browser_press_key') return '### Ran\n' + await sendExt('act', { action: 'press', tabId: a.tabId, key: a.key });
  if (name === 'browser_scroll') return '### Ran\n' + await sendExt('act', { action: 'scroll', tabId: a.tabId, text: String(a.pixels || 600) });
  if (name === 'browser_read') return '### Text\n' + String(await sendExt('read', { tabId: a.tabId }) || '').slice(0, 8000);
  if (name === 'browser_evaluate') return '### Result\n' + JSON.stringify(await sendExt('act', { action: 'eval', tabId: a.tabId, selector: a.expression }));
  if (name === 'browser_take_screenshot') {
    const b64 = await sendExt('shot', { tabId: a.tabId }, 45000);
    return '### Screenshot (PNG base64)\n' + String(b64 || '').slice(0, 200000);
  }
  throw new Error('unknown tool: ' + name);
}

const sessions = new Map();
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, extReady, extInfo }));
    }
    if (url.pathname !== '/mcp') { res.writeHead(404); return res.end('not found'); }
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const headers = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive' };
    const send = (obj) => { res.write('event: message\ndata: ' + JSON.stringify(obj) + '\n\n'); res.end(); };
    if (body.method === 'initialize') {
      const sid = crypto.randomBytes(12).toString('hex');
      sessions.set(sid, true);
      res.writeHead(200, { ...headers, 'mcp-session-id': sid });
      return send({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'arena-browser-extension', version: '1.0.0' } } });
    }
    res.writeHead(200, headers);
    if (body.method === 'tools/list') return send({ jsonrpc: '2.0', id: body.id, result: { tools: TOOLS } });
    if (body.method === 'tools/call') {
      try { const text = await callTool(body.params && body.params.name, body.params && body.params.arguments); return send(ok(body.id, text)); }
      catch (e) { return send(ok(body.id, 'ERROR: ' + String(e.message || e))); }
    }
    if (body.method === 'notifications/initialized') { res.end(); return; }
    return send(fail(body.id, 'method not found: ' + body.method));
  } catch (e) {
    try { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: String(e.message || e) })); } catch {}
  }
});
startWsServer();
server.listen(PORT, '127.0.0.1', () => console.log('[ext-mcp] mcp on http://127.0.0.1:' + PORT + '/mcp'));
