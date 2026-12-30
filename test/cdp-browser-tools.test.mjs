import test from 'node:test';
import assert from 'node:assert/strict';
import { McpManager, BROWSER_TOOLS } from '../desktop/mcp-manager.cjs';

const call = (name, args, deps) => McpManager.prototype._cdpBrowserTool.call({}, name, args, deps);

function fakeSession(reply) {
  const sent = [];
  const handlers = new Map();
  const api = {
    sent,
    closed: false,
    on(ev, fn) { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn); },
    emit(ev, params) { for (const fn of handlers.get(ev) || []) fn(params); },
    async send(method, params) { sent.push({ method, params }); return reply ? reply(method, params, api) : {}; },
    close() { api.closed = true; },
  };
  return api;
}
const via = (sess) => async () => sess;
const targets = (list) => async () => list;

test('tools/list exposes the four CDP browser tools with schemas', () => {
  const names = BROWSER_TOOLS.map((t) => t.name);
  for (const n of ['browser_ext_reload', 'browser_console_read', 'browser_dom_pierce', 'browser_real_input']) {
    assert.ok(names.includes(n), n + ' missing from BROWSER_TOOLS');
    assert.equal(BROWSER_TOOLS.find((t) => t.name === n).inputSchema.type, 'object');
  }
});

test('CDP tools fail gracefully when no browser CDP is configured', async () => {
  const saved = process.env.ARENA_DESKTOP_CDP_URL;
  delete process.env.ARENA_DESKTOP_CDP_URL;
  try {
    for (const n of ['browser_ext_reload', 'browser_console_read', 'browser_dom_pierce', 'browser_real_input']) {
      const r = JSON.parse(await call(n, {}));
      assert.equal(r.ok, false);
      assert.match(r.error, /ARENA_DESKTOP_CDP_URL/);
    }
  } finally {
    if (saved !== undefined) process.env.ARENA_DESKTOP_CDP_URL = saved;
  }
  const unreachable = JSON.parse(await call('browser_console_read', { cdpUrl: 'http://127.0.0.1:1' }, {
    listTargets: async () => { throw new Error('connect ECONNREFUSED'); },
  }));
  assert.equal(unreachable.ok, false);
  assert.match(unreachable.error, /连不上浏览器 CDP/);
});

test('_callBrowserTool routes the CDP tools and keeps the extension tools intact', async () => {
  const routed = await McpManager.prototype._callBrowserTool.call(
    { _cdpBrowserTool: async (name) => 'ROUTED:' + name }, 'browser_dom_pierce', { selector: 'div' });
  assert.equal(routed, 'ROUTED:browser_dom_pierce');
  const status = await McpManager.prototype._callBrowserTool.call(
    { extReady: true, extInfo: 'chrome/18', settings: { gatewayPort: 18800 } }, 'browser_status', {});
  assert.match(status, /extReady=true/);
});

test('browser_ext_reload evaluates chrome.runtime.reload in the extension service worker', async () => {
  const sess = fakeSession();
  const page = [{ id: 'p1', type: 'page', title: 'x', url: 'https://example.com/', ws: 'ws://p' }];
  const none = JSON.parse(await call('browser_ext_reload', { cdpUrl: 'http://127.0.0.1:9222' }, { listTargets: targets(page), connect: via(sess) }));
  assert.equal(none.ok, false);
  assert.match(none.error, /Service Worker/);

  const sw = [{ id: 'sw1', type: 'service_worker', title: 'Arena Bridge', url: 'chrome-extension://bdpohiifjgplbonmeoikoonglcfapgpn/background.js', ws: 'ws://sw' }];
  const ok = JSON.parse(await call('browser_ext_reload', { cdpUrl: 'http://127.0.0.1:9222' }, { listTargets: targets(sw), connect: via(sess) }));
  assert.equal(ok.ok, true);
  assert.equal(ok.reloaded.length, 1);
  assert.equal(sess.sent[0].method, 'Runtime.evaluate');
  assert.match(sess.sent[0].params.expression, /chrome\.runtime\.reload/);
  assert.equal(sess.closed, true);
});

test('browser_console_read collects console, exception and Log entries across targets', async () => {
  const perTarget = new Map();
  const connect = async (ws) => {
    if (!perTarget.has(ws)) perTarget.set(ws, fakeSession((method, params, api) => {
      if (ws === 'ws://p' && method === 'Runtime.enable') {
        api.emit('Runtime.consoleAPICalled', { type: 'log', timestamp: 20, args: [{ value: 'hello' }, { value: 42 }] });
        api.emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom' }, timestamp: 21 } });
      }
      if (ws === 'ws://w' && method === 'Log.enable') {
        api.emit('Log.entryAdded', { entry: { level: 'error', text: 'Failed to load resource', url: 'https://x/a.js', timestamp: 10 } });
      }
      return {};
    }));
    return perTarget.get(ws);
  };
  const list = [
    { id: 'p1', type: 'page', title: 'Tab', url: 'https://example.com/', ws: 'ws://p' },
    { id: 'w1', type: 'service_worker', title: 'SW', url: 'chrome-extension://abc/background.js', ws: 'ws://w' },
    { id: 'bg', type: 'background_page', title: 'ignored', url: 'chrome://extensions', ws: 'ws://bg' },
  ];
  const r = JSON.parse(await call('browser_console_read', { cdpUrl: 'http://127.0.0.1:9222', waitMs: 0 }, { listTargets: targets(list), connect }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.entries.map((e) => e.kind + ':' + e.level), ['log:error', 'console:log', 'exception:error']);
  assert.match(r.entries[1].text, /hello 42/);
  assert.match(r.entries[2].text, /Error: boom/);
  assert.equal(r.entries[0].text, 'Failed to load resource · https://x/a.js');
  // 只选了带 ws 的 page / service_worker 目标（background_page 不进池）
  assert.deepEqual(r.targets.map((t) => t.id), ['p1', 'w1']);
});

test('browser_dom_pierce finds nodes inside closed shadow roots and filters by selector/text', async () => {
  const tree = {
    nodeType: 9, nodeName: '#document', children: [{
      nodeType: 1, nodeName: 'HTML', children: [{
        nodeType: 1, nodeName: 'BODY', children: [{
          nodeType: 1, nodeName: 'DIV', attributes: ['id', 'app', 'class', 'shell'], children: [],
          shadowRoots: [
            { nodeType: 11, shadowRootType: 'open', children: [{ nodeType: 1, nodeName: 'SPAN', attributes: ['class', 'hint'], children: [{ nodeType: 3, nodeValue: 'open root' }] }] },
            { nodeType: 11, shadowRootType: 'closed', children: [{ nodeType: 1, nodeName: 'BUTTON', attributes: ['class', 'btn primary', 'aria-label', 'Go'], children: [{ nodeType: 3, nodeValue: 'Click me now' }] }] },
          ],
        }],
      }],
    }],
  };
  const sess = fakeSession((method) => method === 'DOM.getDocument' ? { root: tree } : {});
  const args = { cdpUrl: 'http://127.0.0.1:9222', selector: 'button.primary', text: 'click me', limit: 10 };
  const r = JSON.parse(await call('browser_dom_pierce', args, { listTargets: targets([{ id: 'p1', type: 'page', title: 'T', url: 'https://e.com/', ws: 'ws://p' }]), connect: via(sess) }));
  assert.equal(r.ok, true);
  assert.equal(r.total, 1);
  assert.equal(r.matches[0].tag, 'button');
  assert.equal(r.matches[0].shadow, 'closed');
  assert.match(r.matches[0].text, /Click me now/);
  assert.equal(r.matches[0].attrs['aria-label'], 'Go');
  assert.equal(sess.sent[0].method, 'DOM.getDocument');
  assert.equal(sess.sent[0].params.pierce, true);
  assert.equal(sess.sent[0].params.depth, -1);
  // 没有 selector/text 要报错
  const bad = JSON.parse(await call('browser_dom_pierce', { cdpUrl: 'http://127.0.0.1:9222' }, { listTargets: targets([{ id: 'p1', type: 'page', title: 'T', url: 'https://e.com/', ws: 'ws://p' }]), connect: via(sess) }));
  assert.equal(bad.ok, false);
});

test('browser_real_input dispatches wheel, click, key and text via CDP Input', async () => {
  const list = targets([{ id: 'p1', type: 'page', title: 'T', url: 'https://e.com/', ws: 'ws://p' }]);
  const sess1 = fakeSession();
  const wheel = JSON.parse(await call('browser_real_input', { cdpUrl: 'http://127.0.0.1:9222', action: 'wheel', x: 100, y: 200, deltaY: -480 }, { listTargets: list, connect: via(sess1) }));
  assert.equal(wheel.ok, true);
  assert.deepEqual(sess1.sent[0], { method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: 100, y: 200, deltaX: 0, deltaY: -480, modifiers: 0, pointerType: 'mouse' } });

  const sess2 = fakeSession();
  const click = JSON.parse(await call('browser_real_input', { cdpUrl: 'http://127.0.0.1:9222', action: 'click', x: 10, y: 20 }, { listTargets: list, connect: via(sess2) }));
  assert.equal(click.ok, true);
  assert.deepEqual(sess2.sent.map((s) => s.params.type), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.equal(sess2.sent[1].params.button, 'left');

  const sess3 = fakeSession();
  const key = JSON.parse(await call('browser_real_input', { cdpUrl: 'http://127.0.0.1:9222', action: 'key', key: 'Enter' }, { listTargets: list, connect: via(sess3) }));
  assert.equal(key.ok, true);
  assert.deepEqual(sess3.sent.map((s) => [s.method, s.params.type]), [['Input.dispatchKeyEvent', 'keyDown'], ['Input.dispatchKeyEvent', 'keyUp']]);

  const sess4 = fakeSession();
  const text = JSON.parse(await call('browser_real_input', { cdpUrl: 'http://127.0.0.1:9222', action: 'text', text: '你好' }, { listTargets: list, connect: via(sess4) }));
  assert.equal(text.ok, true);
  assert.deepEqual(sess4.sent[0], { method: 'Input.insertText', params: { text: '你好' } });

  // 没给坐标的 wheel 用视口中心
  const sess5 = fakeSession((m) => m === 'Runtime.evaluate' ? { result: { value: '{"w":800,"h":600}' } } : {});
  const centered = JSON.parse(await call('browser_real_input', { cdpUrl: 'http://127.0.0.1:9222', action: 'wheel', deltaY: 300 }, { listTargets: list, connect: via(sess5) }));
  assert.deepEqual(centered.dispatched, { x: 400, y: 300, deltaX: 0, deltaY: 300 });
});

test('browser_ext_errors reads extension errors from the chrome://extensions page', async () => {
  const extTarget = [{ id: 'ex1', type: 'page', title: 'Extensions', url: 'chrome://extensions/', ws: 'ws://ext' }];
  const evalResult = { result: { value: { ok: true, extensions: [
    { id: 'a', name: 'Arena Bridge', state: 'ENABLED', version: '1.0.0', runtimeErrors: [{ message: 'boom', source: 'background.js', severity: 'error' }], manifestErrors: [] },
    { id: 'b', name: 'Clean', state: 'ENABLED', version: '2.0.0', runtimeErrors: [], manifestErrors: [] },
  ] } } };
  const sess = fakeSession((m) => m === 'Runtime.evaluate' ? evalResult : {});
  const r = JSON.parse(await call('browser_ext_errors', { cdpUrl: 'http://127.0.0.1:9222' }, { listTargets: targets(extTarget), connect: via(sess) }));
  assert.equal(r.ok, true);
  assert.equal(r.total, 2);
  assert.equal(r.withErrors, 1);
  assert.equal(r.extensions[0].name, 'Arena Bridge');
  assert.match(r.extensions[0].errors[0].message, /boom/);
  assert.equal(sess.sent[0].method, 'Runtime.evaluate');
  assert.equal(sess.sent[0].params.awaitPromise, true);
  // all:true 返回全部扩展
  const sess2 = fakeSession((m) => m === 'Runtime.evaluate' ? evalResult : {});
  const all = JSON.parse(await call('browser_ext_errors', { cdpUrl: 'http://127.0.0.1:9222', all: true }, { listTargets: targets(extTarget), connect: via(sess2) }));
  assert.equal(all.extensions.length, 2);
  // extensionId 过滤
  const sess2b = fakeSession((m) => m === 'Runtime.evaluate' ? evalResult : {});
  const only = JSON.parse(await call('browser_ext_errors', { cdpUrl: 'http://127.0.0.1:9222', extensionId: 'b', all: true }, { listTargets: targets(extTarget), connect: via(sess2b) }));
  assert.deepEqual(only.extensions.map((e) => e.id), ['b']);
  // 没有 chrome://extensions 且打不开 → 优雅报错
  const sess3 = fakeSession();
  const none = JSON.parse(await call('browser_ext_errors', { cdpUrl: 'http://127.0.0.1:9222' }, { listTargets: targets([]), connect: via(sess3), openTarget: async () => null }));
  assert.equal(none.ok, false);
  assert.match(none.error, /chrome:\/\/extensions/);
  // 自动打开 chrome://extensions 的路径
  const sess4 = fakeSession((m) => m === 'Runtime.evaluate' ? evalResult : {});
  const opened = JSON.parse(await call('browser_ext_errors', { cdpUrl: 'http://127.0.0.1:9222' }, { listTargets: targets([]), connect: via(sess4), openTarget: async (url) => url === 'chrome://extensions' ? extTarget[0] : null }));
  assert.equal(opened.ok, true);
  assert.equal(opened.withErrors, 1);
});
