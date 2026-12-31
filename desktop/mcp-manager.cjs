// MCP 运行时管理器（精简版）：
// - 对外只有一个网关口 18800，Cloudflare、Tailscale 或服务器中转均连接此网关。
// - 浏览器桥（自建扩展）并入网关进程：扩展连 ws://127.0.0.1:18800/ext，
//   模型走 /browser/mcp 内部处理，不再有 8768/8771 独立进程。
// - 授权在网关层强制执行：token 带时长/目录，高危工具可本机弹窗审批，全部调用写审计日志。
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { ControlSession } = require('./control-session.cjs');
const { createRotatingLog } = require('./rotating-log.cjs');
const { PowerShellJobs } = require('./powershell-jobs.cjs');
const BROWSER_BRIDGE_VERSION = 19;
const DEFAULT_SETTINGS = {
  gatewayPort: 18800,
  windowsPort: 8765,
    browser: 'msedge',
    userDataDir: '',
  browserMode: 'bridge',
    profileDirName: 'Default',
    // 授权（时长 + 文件夹 + 高危审批）
  authDuration: 'long',  // 15m | 1h | 1d | 3d | 7d | long
  authDirMode: 'all',       // all | folder
  authDir: '',
  authApproveDangerous: true,
  tunnelMode: 'cf', // cf | tailscale | server
  serverUrl: '', // 直达服务器固定地址，如 https://arena.example.com
};
const DANGEROUS_TOOLS = new Set(['PowerShell', 'Registry', 'browser_evaluate', 'browser_run_code_unsafe']);
const DURATION_LABEL = { '15m': '15 分钟', '1h': '1 小时', '1d': '1 天', '3d': '3 天', '7d': '7 天', long: '永久' };
const DURATION_MS = { '15m': 900e3, '1h': 3600e3, '1d': 86400e3, '3d': 259200e3, '7d': 604800e3, long: 0 };
const CAPSULE_TOOLS = new Set(['Click','Type','Scroll','Move','Shortcut','MultiSelect','MultiEdit','Screenshot','Snapshot','DisplayInventory']);
function isCapsuleTool(n){ return CAPSULE_TOOLS.has(n) || /^browser_/.test(String(n)); } // 浏览器/桌面都触发活动钩子；main 两条链都显示蓝框+胶囊（受控即出双视觉）
// Arena 网关自有工具：/windows/mcp 下本地实现（不依赖 windows-mcp 后端），tools/list 时合并注入
const GATEWAY_TOOLS = [
  { name:'PowerShell', description:'Run PowerShell with separate stdout/stderr, exitCode and explicit empty-output state. Long commands return a jobId after yield_ms; poll PowerShellJob. timeout is the execution limit in seconds (default 300, max 3600). Empty output does not confirm a launched process: use Start-Process -PassThru -ErrorAction Stop and verify its PID.', inputSchema:{type:'object',properties:{command:{type:'string'},timeout:{type:'number',minimum:1,maximum:3600},max_output:{type:'integer',minimum:100,maximum:100000},yield_ms:{type:'integer',minimum:0,maximum:10000}},required:['command']} },
  { name:'PowerShellJob', description:'Read or cancel a previously authorized PowerShell job. Cannot execute new commands. Jobs and output expire after completion and are available only under the same token and directory scope.',inputSchema:{type:'object',properties:{jobId:{type:'string'},action:{type:'string',enum:['read','cancel']}},required:['jobId']} },
  { name: 'file_replace', description: '原子文本替换：读文件→计数校验→替换→UTF8 无 BOM 写回（顺带移除既有 BOM）。old 为精确字符串匹配；expectCount 提供时校验出现次数，不符则不写盘；old 已不存在而 new 已存在时返回 already-applied（幂等）。改代码首选，避免整文件重写导致的 BOM/转义/编码污染',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: '文件完整路径' }, old: { type: 'string' }, new: { type: 'string' }, expectCount: { type: 'integer', description: '期望替换出现次数，可选' } }, required: ['path', 'old', 'new'] } },
  { name: 'process_list', description: '列出进程（pid/name/命令行截断300字符），可按名称或命令行子串过滤（不区分大小写）。用于排查端口占用、残留进程',
    inputSchema: { type: 'object', properties: { filter: { type: 'string', description: '按 Name 或 CommandLine 子串过滤，可选' }, limit: { type: 'integer', description: '最多返回条数，默认 100，上限 500' } } } },
  { name: 'log_tail', description: '读取日志文件最后 N 行（默认 200，上限 2000；文件超 8MB 只读尾部）。path 支持 %TEMP% 等环境变量展开',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, lines: { type: 'integer', description: '返回行数，默认 200' } }, required: ['path'] } },
  { name: 'gateway_status', description: '一键查看网关状态：网关/电脑操作/浏览器扩展链路、隧道方式与地址、generation（网关启动代次）、当前在途请求数、控制会话归属、各组件状态',
    inputSchema: { type: 'object', properties: {} } },
];
const GATEWAY_TOOL_NAMES = new Set(GATEWAY_TOOLS.map(t => t.name));
function needsControlSession(name, args) {
  if (name === 'ControlStatus') return false;
  if (name === 'browser_status' || (name === 'browser_tabs' && (!args?.action || args.action === 'list'))) return false;
  return isCapsuleTool(name) || name === 'App';
}
const TASK_GROUP_SCHEMA = {task:{type:'string',description:'当前任务的简短中文名称，例如：调研浏览器自动化。新任务首次开页时填写，后续保持一致；不要包含账号或令牌'},taskId:{type:'string',description:'任务稳定标识；同一任务保持一致，不同任务使用不同值'},icon:{anyOf:[{type:'string'},{type:'boolean',enum:[false]}],description:'可选单个小图标；省略时按任务少量自动配图标，false 不加图标'},color:{type:'string',enum:['grey','blue','red','yellow','green','pink','purple','cyan','orange']}};
const BROWSER_TOOLS = [
  { name: 'browser_status', description: '查看浏览器扩展连接状态', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_tabs', description: '列出/新建/切换/关闭/分组真实浏览器标签页。action: list | new | activate | close | group。activate 携带 tabId，将目标标签及其浏览器窗口切到前台，适合需要看见操作的任务；new 新开后台标签；新任务首次调用时提供 task/taskId，后续同任务保持一致，自动复用任务分组（可选 icon）；incognito:true 开无痕窗口，需扩展无痕权限；group 把 tabIds 分组，可传 name/color', inputSchema: { type: 'object', properties: { ...TASK_GROUP_SCHEMA, action: { type: 'string', enum: ['list', 'new', 'activate', 'close', 'group'] }, url: { type: 'string' }, incognito: { type: 'boolean' }, tabId: { type: 'number' }, tabIds: { type: 'array', items: { type: 'number' } }, name: { type: 'string' }, color: { type: 'string' } } } },
  { name: 'browser_navigate', description: '在我已登录的真实浏览器打开指定 URL：带 tabId 在该标签打开，不带则新开标签并自动按任务分组；创建新任务页面时提供 task/taskId，可选 icon', inputSchema: { type: 'object', properties: { ...TASK_GROUP_SCHEMA, url: { type: 'string' }, tabId: { type: 'number' } }, required: ['url'] } },
  { name: 'browser_move', description: '在浏览器视口内移动光标并悬停，不移动 Windows 系统鼠标。x/y 为网页 CSS 像素；path 可选 auto、straight（直线）、arc（弧线）', inputSchema: { type: 'object', properties: { tabId: { type: 'integer' }, x: { type: 'number', minimum: 0 }, y: { type: 'number', minimum: 0 }, path: { type: 'string', enum: ['auto','straight','arc'] } }, required: ['tabId','x','y'] } },
  { name: 'browser_click', description: '按 CSS/text=选择器点击，或提供 tabId+x+y 按视口 CSS 坐标真实点击（支持封闭 Shadow 页面）。两种方式二选一', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string' }, x: { type: 'number', minimum: 0 }, y: { type: 'number', minimum: 0 }, path: { type: 'string', enum: ['auto','straight','arc'] } }, anyOf: [{ required: ['selector'] },{ required: ['tabId','x','y'] }] } },
  { name: 'browser_type', description: '向输入框输入文本', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, selector: { type: 'string' }, text: { type: 'string' } }, required: ['selector', 'text'] } },
  { name: 'browser_press_key', description: '在当前焦点元素上按键', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, key: { type: 'string' } }, required: ['key'] } },
  { name: 'browser_scroll', description: '滚动页面', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, pixels: { type: 'number' } } } },
  { name: 'browser_read', description: '读取页面正文文本', inputSchema: { type: 'object', properties: { tabId: { type: 'number' } } } },
  { name: 'browser_evaluate', description: '在页面 MAIN 世界执行 JS 并返回结果', inputSchema: { type: 'object', properties: { tabId: { type: 'number' }, expression: { type: 'string' } }, required: ['expression'] } },
  { name: 'browser_take_screenshot', description: '截取标签页 PNG 截图，返回 base64 文本',
    inputSchema: { type: 'object', properties: { tabId: { type: 'number' } } } },
  { name: 'browser_ext_reload', description: '让已安装的浏览器扩展 Service Worker 重新加载（CDP 执行 chrome.runtime.reload），改完扩展文件后不用手动点刷新。需要浏览器以调试端口启动并设置 ARENA_DESKTOP_CDP_URL', inputSchema: { type: 'object', properties: { extensionId: { type: 'string', description: '只重载指定扩展 id（可选）' } } } },
  { name: 'browser_console_read', description: '经 CDP 读取页面/扩展 Service Worker 的控制台日志与未捕获异常（含 Log 域已缓存的条目 + 短暂等待新条目）。需要浏览器调试端口与 ARENA_DESKTOP_CDP_URL', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '页面 URL/标题子串过滤（可选）' }, targetId: { type: 'string', description: 'CDP target id（可选）' }, waitMs: { type: 'integer', description: '等待新日志的毫秒数，默认 700，最大 3000' }, limit: { type: 'integer', description: '返回条数上限，默认 100' } } } },
  { name: 'browser_dom_pierce', description: '经 CDP 穿透 open/closed Shadow DOM 查询节点（DOM.getDocument pierce），可读关闭式 Shadow Root 里的元素与文本。selector 支持 标签/#id/.class/[attr=值] 复合写法', inputSchema: { type: 'object', properties: { target: { type: 'string' }, targetId: { type: 'string' }, selector: { type: 'string' }, text: { type: 'string' }, limit: { type: 'integer', description: '返回条数上限，默认 50' } } } },
  { name: 'browser_real_input', description: '经 CDP 向页面派发真实输入事件（滚轮/点击/移动/按键/输入文本），不依赖扩展。action: wheel | click | move | key | text', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['wheel','click','move','key','text'] }, target: { type: 'string' }, targetId: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, deltaX: { type: 'number' }, deltaY: { type: 'number' }, pixels: { type: 'number' }, button: { type: 'string', enum: ['left','right','middle'] }, clickCount: { type: 'integer' }, key: { type: 'string' }, code: { type: 'string' }, text: { type: 'string' } }, required: ['action'] } },
  { name: 'browser_ext_errors', description: '读取浏览器扩展错误页数据（经 CDP 在 chrome://extensions 页调用 chrome.developerPrivate.getExtensionsInfo），返回各扩展运行期错误与 manifest 错误。需要浏览器调试端口与 ARENA_DESKTOP_CDP_URL', inputSchema: { type: 'object', properties: { all: { type: 'boolean', description: 'true=返回全部扩展；默认只返回有错误的' }, extensionId: { type: 'string', description: '只看指定扩展 id（可选）' } } } },
];
const CDP_BROWSER_TOOLS = new Set(['browser_ext_reload', 'browser_console_read', 'browser_dom_pierce', 'browser_real_input', 'browser_ext_errors']);
const WINDOWS_TOOLS = 'ControlStatus, App, DisplayInventory, PowerShell, PowerShellJob, FileSystem, Snapshot, Screenshot, Click, Type, Scroll, Move, Shortcut, Wait, WaitFor, Scrape, MultiSelect, MultiEdit, Clipboard, Process, Notification, Registry';
function coldstartAuthLine(issued) {
  return '授权有效期：' + DURATION_LABEL[issued.duration]
    + (issued.exp ? '（至 ' + new Date(issued.exp).toLocaleString('zh-CN') + '）' : '')
    + '；目录：' + (issued.dirMode === 'folder' ? '仅限 ' + issued.dir : '整机')
    + (issued.approveDangerous ? '；高危工具（PowerShell/Registry/删除等）需本机弹窗批准' : '')
    + '。目录外的文件调用会被网关拒绝并说明原因，不要反复重试被拒的工具。';
}
const DEFAULT_COLDSTART_TEMPLATE = [
  '【Arena 冷启动包：本地电脑 MCP 已就绪】',
  '',
  '你现在可以通过下面两个 MCP（JSON-RPC over Streamable HTTP）直接操控我的 Windows 电脑。两个端点都需要请求头：',
  'Authorization: Bearer {{TOKEN}}',
  '{{AUTH_LINE}}',
  '',
  '1) 桌面 / 系统 / 文件 MCP（Windows-MCP）',
  '   URL: {{BASE}}/windows/mcp',
  '   工具：{{WINDOWS_TOOLS}}',
  '   用法：桌面操作前先调用 Snapshot 查看当前窗口/控件/可交互元素（需要视觉上下文可用 Screenshot）；',
  '   然后用 Click / Type / Move / Scroll / Shortcut 按元素或坐标操作；Wait / WaitFor 等待界面变化；',
  '   App 用于启动/切换/调整窗口；PowerShell 跑命令和后台任务；FileSystem 读写文件；',
  '   PowerShell 返回 stdout/stderr/exitCode；长任务先返回 jobId，用 PowerShellJob 读取或取消。空输出不代表子程序已启动，Start-Process 请带 -PassThru -ErrorAction Stop 并核对 PID。',
  '   Clipboard 剪贴板；Process 进程；Registry 注册表；Notification 通知；MultiEdit/MultiSelect 批量操作。',
  '   每步操作后如果界面可能变化，重新 Snapshot 确认；优先用 PowerShell/FileSystem 完成不需要 GUI 的操作。',
  '',
  '2) 浏览器 MCP（自建 Arena MCP Bridge 扩展，直连我正在开的 Chrome/Edge，已登录态可用）',
  '   URL: {{BASE}}/browser/mcp',
  '   工具：{{BROWSER_TOOLS}}',
  '   用法：这是我真实开着的浏览器（不是新开的隔离浏览器）。先 browser_status 确认扩展已连接；browser_tabs action=list 看现有标签和分组。需要看见操作时，用 browser_tabs action=activate + tabId 把目标标签及浏览器窗口切到前台。',
  '   新开网页用 browser_tabs action=new + url，新标签按任务分组：提供简短 task、稳定 taskId，可选 icon；同任务保持 taskId 一致；无痕窗口 action=new + incognito:true（需开启扩展无痕权限，未开启返回明确错误）；也可再用 action=group 把指定 tabIds 分组并命名/设色，action=close 关标签。',
  '   在已有标签打开网址用 browser_navigate（带 tabId 就在该标签打开，不带就新开并自动分组）；读正文 browser_read，点击 browser_click（CSS 选择器或 text=文案），输入 browser_type，滚动 browser_scroll，截图 browser_take_screenshot。不要乱关我原有的标签。',
  '',
  '调用规则：',
  '- 若你的平台支持配置 MCP 服务器 URL：直接添加以上两个 Streamable HTTP MCP，并设置 Authorization 请求头。',
  '- 若手动用 curl/代码调用：先 POST initialize，再 tools/list、tools/call；每个请求都带上面的 Authorization 头。',
  '- 浏览器优先级：网页操作优先走自建浏览器插件（Arena MCP Bridge，操作我真实浏览器并自动分组）；桌面/系统/文件用 Windows-MCP。',
  '- 工具以我的电脑本机用户权限运行，只做当前任务需要的操作；完成后汇报结果，未执行或失败的步骤明确说明。',
  '- 这条公网隧道仅在当前工作台运行期间有效（Tailscale/直达服务器固定地址关开不变，Cloudflare 临时地址每次变）；授权过期后请求会返回 401，在本机授权页重选时长保存即可续期（不用重发包）；吊销后需重新发送冷启动包。',
].join('\n');
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function wsSendText(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  let header;
  if (payload.length < 126) { header = Buffer.from([0x81, payload.length]); }
  else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
  socket.write(Buffer.concat([header, payload]));
}
function isPathInside(child, parent) {
  const c = path.resolve(String(child || '')).toLowerCase();
  const p = path.resolve(String(parent || '')).toLowerCase();
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}
function extractPaths(args) {
  const out = [];
  const walk = (o, key) => {
    if (!o) return;
    if (typeof o === 'string') {
      if (/path|dir|file|folder/i.test(key || '') && /^[a-zA-Z]:[\\/]/.test(o)) out.push(o);
      return;
    }
    if (Array.isArray(o)) { o.forEach(v => walk(v, key)); return; }
    if (typeof o === 'object') Object.entries(o).forEach(([k, v]) => walk(v, k));
  };
  walk(args, '');
  return out;
}
function isDeleteCall(name, args) {
  if (name !== 'FileSystem') return false;
  const s = JSON.stringify(args || {}).toLowerCase();
  return /"mode"\s*:\s*"(delete|remove|rm|unlink)"|"action"\s*:\s*"(delete|remove|rm|unlink)"/.test(s);
}
function tunnelLabel(m) { return m === 'tailscale' ? 'Tailscale' : m === 'server' ? '直达服务器' : 'Cloudflare'; }
// ---- 浏览器 CDP 直连工具（走 /browser 工具组）----
// 需要浏览器以 --remote-debugging-port=9222 启动（仅回环）并设置 ARENA_DESKTOP_CDP_URL=http://127.0.0.1:9222。
// 模块内函数都 this-free，deps.listTargets / deps.connect 可在单测里替换。
function cdpHttpJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(new Error('CDP 返回不是 JSON：' + String((e && e.message) || e))); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('CDP 请求超时：' + url)));
  });
}
async function cdpListTargets(base) {
  const list = await cdpHttpJson(String(base).replace(/\/+$/, '') + '/json/list');
  if (!Array.isArray(list)) throw new Error('CDP /json/list 返回格式异常');
  return list.map(t => ({ id: String((t && t.id) || ''), type: String((t && t.type) || ''), title: String((t && t.title) || ''), url: String((t && t.url) || ''), ws: String((t && t.webSocketDebuggerUrl) || '') }));
}
function openCdpSocket(wsUrl, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') { reject(new Error('当前运行时没有 WebSocket，无法直连 CDP')); return; }
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) { reject(new Error('CDP WebSocket 创建失败：' + String((e && e.message) || e))); return; }
    let seq = 0, opened = false, settled = false;
    const pending = new Map();
    const listeners = new Map();
    const fail = (err) => { for (const p of pending.values()) p.reject(err); pending.clear(); };
    const timer = setTimeout(() => { if (!opened && !settled) { settled = true; try { ws.close(); } catch {} reject(new Error('CDP 连接超时：' + wsUrl)); } }, timeoutMs);
    const api = {
      send(method, params = {}, t = timeoutMs) {
        return new Promise((res, rej) => {
          seq += 1; const id = seq;
          const to = setTimeout(() => { if (pending.delete(id)) rej(new Error('CDP 命令超时：' + method)); }, t);
          pending.set(id, { resolve: (v) => { clearTimeout(to); res(v); }, reject: (e) => { clearTimeout(to); rej(e); } });
          try { ws.send(JSON.stringify({ id, method, params })); }
          catch (e) { const p = pending.get(id); if (p) { clearTimeout(to); pending.delete(id); rej(e); } }
        });
      },
      on(event, fn) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(fn); },
      close() { try { ws.close(); } catch {} },
    };
    ws.addEventListener('open', () => { if (settled) return; settled = true; opened = true; clearTimeout(timer); resolve(api); });
    ws.addEventListener('error', () => { if (!opened) { if (!settled) { settled = true; clearTimeout(timer); reject(new Error('CDP 连接失败（确认浏览器以 --remote-debugging-port 启动且端口一致）')); } } });
    ws.addEventListener('close', () => {
      const err = new Error('CDP 连接已关闭');
      if (!opened) { if (!settled) { settled = true; clearTimeout(timer); reject(err); } } else fail(err);
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id); pending.delete(msg.id);
        if (msg.error) p.reject(new Error('CDP ' + (msg.error.message || JSON.stringify(msg.error)))); else p.resolve(msg.result || {});
      } else if (msg.method) {
        for (const fn of (listeners.get(msg.method) || [])) { try { fn(msg.params || {}); } catch {} }
      }
    });
  });
}
function cdpPickTargets(all, args = {}) {
  let ts = all.filter(t => t.ws);
  if (args.targetId) ts = ts.filter(t => t.id === String(args.targetId));
  if (args.target) { const q = String(args.target).toLowerCase(); ts = ts.filter(t => (t.url + ' ' + t.title).toLowerCase().includes(q)); }
  return ts;
}
function cdpPickPage(all, args = {}) {
  const ts = cdpPickTargets(all, args);
  const explicit = args.target || args.targetId;
  if (explicit) return ts.find(t => t.type === 'page') || ts[0] || null;
  return ts.find(t => t.type === 'page') || null;
}
function cdpSelectorMatch(node, sel) {
  let rest = String(sel || '').trim();
  if (!rest) return true;
  const attrs = {};
  for (let i = 0; node.attributes && i < node.attributes.length; i += 2) attrs[String(node.attributes[i]).toLowerCase()] = String(node.attributes[i + 1]);
  const tag = String(node.nodeName || '').toLowerCase();
  const tm = rest.match(/^([a-zA-Z][\w-]*)/);
  if (tm) { if (tag !== tm[1].toLowerCase()) return false; rest = rest.slice(tm[0].length); }
  while (rest.length) {
    if (rest[0] === '#') {
      const m = rest.match(/^#([\w-]+)/); if (!m || attrs.id !== m[1]) return false; rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = rest.match(/^\.([\w-]+)/); if (!m) return false;
      if (!(' ' + String(attrs.class || '') + ' ').includes(' ' + m[1] + ' ')) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      const m = rest.match(/^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/); if (!m) return false;
      const key = m[1].toLowerCase(); if (!(key in attrs)) return false;
      const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4];
      if (val !== undefined && attrs[key] !== val) return false;
      rest = rest.slice(m[0].length);
    } else return false;
  }
  return true;
}
function cdpNodeText(node, cap = 400) {
  let out = '';
  const walk = (n) => {
    if (!n || out.length > cap) return;
    if (n.nodeType === 3) { out += String(n.nodeValue || ''); return; }
    for (const c of n.children || []) walk(c);
  };
  walk(node);
  return out.replace(/\s+/g, ' ').trim();
}
function cdpConsoleArgText(a) {
  if (!a) return '';
  if (Object.prototype.hasOwnProperty.call(a, 'value')) {
    try { return typeof a.value === 'string' ? a.value : JSON.stringify(a.value); } catch { return String(a.value); }
  }
  return String(a.description != null ? a.description : a.unserializableValue != null ? a.unserializableValue : a.type || '');
}
async function cdpExtReload(targets, args, connect) {
  const want = String(args.extensionId || '').trim();
  const workers = targets.filter(t => t.ws && t.type === 'service_worker' && /^chrome-extension:\/\//i.test(t.url) && (!want || t.url.includes(want)));
  if (!workers.length) {
    return JSON.stringify({ ok: false, error: '没找到扩展 Service Worker（确认扩展已启用并在浏览器里打开过；建议先用 browser_status 确认扩展已连接）',
      workers: targets.filter(t => t.type === 'service_worker').map(t => ({ id: t.id, url: t.url.slice(0, 160) })) });
  }
  const reloaded = [], errors = [];
  for (const w of workers) {
    let s = null;
    try {
      s = await connect(w.ws);
      await s.send('Runtime.evaluate', { expression: "setTimeout(function(){chrome.runtime.reload();},80); 'scheduled'", returnByValue: true });
      reloaded.push({ id: w.id, url: w.url.slice(0, 160) });
    } catch (e) { errors.push({ url: w.url.slice(0, 160), error: String((e && e.message) || e) }); }
    finally { try { if (s) s.close(); } catch {} }
  }
  if (!reloaded.length) return JSON.stringify({ ok: false, error: '调用 chrome.runtime.reload 失败', errors });
  return JSON.stringify({ ok: true, reloaded, errors, hint: '已请求扩展重载；Service Worker 1~2 秒后重启，稍后用 browser_status 看 extReady' });
}
async function cdpConsoleRead(targets, args, connect) {
  let pool = targets.filter(t => t.ws && (t.type === 'page' || t.type === 'service_worker' || t.type === 'iframe'));
  if (args.targetId) pool = pool.filter(t => t.id === String(args.targetId));
  if (args.target) { const q = String(args.target).toLowerCase(); pool = pool.filter(t => (t.url + ' ' + t.title).toLowerCase().includes(q)); }
  if (!pool.length) return JSON.stringify({ ok: false, error: '没有匹配的页面/Service Worker target' });
  const limit = Math.max(1, Math.min(500, Number(args.limit) || 100));
  const waitRaw = args.waitMs === undefined ? 700 : Number(args.waitMs);
  const waitMs = Math.max(0, Math.min(3000, Number.isFinite(waitRaw) ? waitRaw : 700));
  const entries = [], sessions = [];
  const push = (t, kind, level, text, ts) => {
    if (entries.length >= limit * 4) return;
    entries.push({ target: String(t.title || t.url || '').slice(0, 80), kind, level, text: String(text || '').slice(0, 600), ts: Number(ts) || 0 });
  };
  for (const t of pool.slice(0, 8)) {
    let s = null;
    try {
      s = await connect(t.ws);
      s.on('Runtime.consoleAPICalled', p => push(t, 'console', String((p && p.type) || 'log'), ((p && p.args) || []).map(cdpConsoleArgText).join(' '), p && p.timestamp));
      s.on('Runtime.exceptionThrown', p => { const d = (p && p.exceptionDetails) || {}; push(t, 'exception', 'error', (d.exception && (d.exception.description || d.exception.value)) || d.text || 'exception', d.timestamp); });
      s.on('Log.entryAdded', p => { const e = (p && p.entry) || {}; push(t, 'log', String(e.level || 'info'), [e.text, e.url].filter(Boolean).join(' · '), e.timestamp); });
      await s.send('Runtime.enable');
      await s.send('Log.enable');
      sessions.push(s);
    } catch (e) { try { if (s) s.close(); } catch {} }
  }
  if (!sessions.length) return JSON.stringify({ ok: false, error: '连不上任何 CDP target', targets: pool.map(t => ({ id: t.id, type: t.type, url: t.url.slice(0, 120) })) });
  if (waitMs) await new Promise(r => setTimeout(r, waitMs));
  for (const s of sessions) { try { s.close(); } catch {} }
  entries.sort((a, b) => a.ts - b.ts);
  return JSON.stringify({ ok: true, waitedMs: waitMs, total: entries.length, entries: entries.slice(-limit), targets: pool.map(t => ({ id: t.id, type: t.type, url: t.url.slice(0, 120) })) });
}
async function cdpDomPierce(targets, args, connect) {
  const t = cdpPickPage(targets, args);
  if (!t) return JSON.stringify({ ok: false, error: '没有匹配的页面 target' });
  const selector = String(args.selector || '').trim();
  const textQ = String(args.text || '').trim();
  if (!selector && !textQ) return JSON.stringify({ ok: false, error: '需要 selector 或 text 参数' });
  const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
  const s = await connect(t.ws);
  try {
    const doc = await s.send('DOM.getDocument', { depth: -1, pierce: true }, 20000);
    const root = doc && doc.root;
    if (!root) return JSON.stringify({ ok: false, error: 'DOM.getDocument 没有返回 root' });
    const matches = [];
    let scanned = 0, shadows = 0;
    const attrsOf = (n) => { const o = {}; for (let i = 0; n.attributes && i < n.attributes.length; i += 2) o[String(n.attributes[i])] = String(n.attributes[i + 1]); return o; };
    const visit = (n, shadow) => {
      if (!n || matches.length >= limit * 2) return;
      if (n.nodeType === 1) {
        scanned += 1;
        const okSel = !selector || cdpSelectorMatch(n, selector);
        const okText = !textQ || cdpNodeText(n).toLowerCase().includes(textQ.toLowerCase());
        if (okSel && okText) {
          const a = attrsOf(n), keep = {};
          for (const k of ['id', 'class', 'href', 'src', 'role', 'aria-label', 'placeholder', 'name', 'type', 'data-testid']) if (a[k] !== undefined) keep[k] = String(a[k]).slice(0, 120);
          matches.push({ tag: String(n.nodeName || '').toLowerCase(), attrs: keep, text: cdpNodeText(n, 160).slice(0, 160), shadow: shadow || null, backendNodeId: n.backendNodeId });
        }
      }
      for (const c of n.children || []) visit(c, shadow);
      for (const sr of n.shadowRoots || []) { shadows += 1; visit(sr, sr.shadowRootType || 'open'); }
    };
    visit(root, null);
    return JSON.stringify({ ok: true, target: { id: t.id, url: t.url.slice(0, 160), title: t.title.slice(0, 80) },
      scanned: { elements: scanned, shadowRoots: shadows }, total: matches.length, matches: matches.slice(0, limit),
      hint: '穿透 open/closed Shadow DOM（CDP DOM.getDocument pierce）；selector 支持 标签/#id/.class/[attr=值] 复合写法' });
  } finally { try { s.close(); } catch {} }
}
async function cdpRealInput(targets, args, connect) {
  const t = cdpPickPage(targets, args);
  if (!t) return JSON.stringify({ ok: false, error: '没有匹配的页面 target' });
  const action = String(args.action || '').trim();
  const mods = Number(args.modifiers) || 0;
  const s = await connect(t.ws);
  try {
    const targetInfo = { id: t.id, url: t.url.slice(0, 160), title: t.title.slice(0, 80) };
    if (action === 'wheel' || action === 'click' || action === 'move') {
      let x = Number(args.x), y = Number(args.y);
      if (action === 'wheel' && (!Number.isFinite(x) || !Number.isFinite(y))) {
        const vp = await s.send('Runtime.evaluate', { expression: 'JSON.stringify({w:innerWidth,h:innerHeight})', returnByValue: true });
        let w = 1280, h = 800;
        try { const j = JSON.parse((vp && vp.result && vp.result.value) || '{}'); w = Number(j.w) || w; h = Number(j.h) || h; } catch {}
        x = Math.round(w / 2); y = Math.round(h / 2);
      }
      if (!Number.isFinite(x) || !Number.isFinite(y)) return JSON.stringify({ ok: false, error: action + ' 需要数字 x/y' });
      if (action === 'wheel') {
        const dx = Number(args.deltaX) || 0;
        const dyRaw = args.deltaY !== undefined ? Number(args.deltaY) : (args.pixels !== undefined ? Number(args.pixels) : 600);
        const dy = Number.isFinite(dyRaw) ? dyRaw : 600;
        await s.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy, modifiers: mods, pointerType: 'mouse' });
        return JSON.stringify({ ok: true, action: 'wheel', target: targetInfo, dispatched: { x, y, deltaX: dx, deltaY: dy } });
      }
      if (action === 'move') {
        await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers: mods, pointerType: 'mouse' });
        return JSON.stringify({ ok: true, action: 'move', target: targetInfo, dispatched: { x, y } });
      }
      const button = ['left', 'right', 'middle'].includes(args.button) ? args.button : 'left';
      const clickCount = Math.max(1, Math.min(3, Number(args.clickCount) || 1));
      await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers: mods, pointerType: 'mouse' });
      await s.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount, modifiers: mods, pointerType: 'mouse' });
      await s.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount, modifiers: mods, pointerType: 'mouse' });
      return JSON.stringify({ ok: true, action: 'click', target: targetInfo, dispatched: { x, y, button, clickCount } });
    }
    if (action === 'key') {
      const key = String(args.key || '');
      if (!key) return JSON.stringify({ ok: false, error: 'key 需要 key 参数（如 Enter / Tab / a）' });
      const code = String(args.code || '');
      const text = key.length === 1 ? key : undefined;
      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text, modifiers: mods });
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers: mods });
      return JSON.stringify({ ok: true, action: 'key', target: targetInfo, dispatched: { key, code } });
    }
    if (action === 'text') {
      const text = String(args.text || '');
      if (!text) return JSON.stringify({ ok: false, error: 'text 需要 text 参数' });
      await s.send('Input.insertText', { text });
      return JSON.stringify({ ok: true, action: 'text', target: targetInfo, dispatched: { length: text.length } });
    }
    return JSON.stringify({ ok: false, error: '未知 action：' + action + '（支持 wheel/click/move/key/text）' });
  } finally { try { s.close(); } catch {} }
}
function cdpHttpRequest(url, method = 'GET', timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('无效的 CDP 地址：' + url)); return; }
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); } });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('CDP 请求超时：' + url)));
    req.end();
  });
}
async function cdpOpenTarget(base, url) {
  const root = String(base).replace(/\/+$/, '');
  for (const method of ['PUT', 'GET']) {
    try {
      const t = await cdpHttpRequest(root + '/json/new?' + url, method, 5000);
      if (t && t.webSocketDebuggerUrl) return { id: String(t.id || ''), type: String(t.type || 'page'), title: String(t.title || ''), url: String(t.url || url), ws: String(t.webSocketDebuggerUrl) };
    } catch {}
  }
  return null;
}
const CDP_EXT_ERRORS_EVAL = `new Promise((resolve) => {
  const api = window.chrome && chrome.developerPrivate;
  if (!api || !api.getExtensionsInfo) { resolve({ ok: false, error: 'chrome.developerPrivate 不可用（确认打开的是 chrome://extensions）' }); return; }
  const done = (list) => resolve({ ok: true, extensions: (list || []).map(e => ({
    id: e.id, name: e.name, state: e.state, version: e.version,
    runtimeErrors: (e.runtimeErrors || []).map(r => ({ message: r.message, source: r.source, severity: r.severity })),
    manifestErrors: (e.manifestErrors || []).map(r => ({ message: r.message })),
  })) });
  try { api.getExtensionsInfo({ includeDisabled: true, includeTerminated: true }, done); }
  catch (e) { try { api.getExtensionsInfo(done); } catch (e2) { resolve({ ok: false, error: String((e2 && e2.message) || e2) }); } }
})`;
async function cdpExtErrors(targets, args, connect, openTarget) {
  let t = targets.find(x => x.ws && x.type === 'page' && /^chrome:\/\/extensions/i.test(x.url));
  if (!t && typeof openTarget === 'function') {
    try { t = await openTarget('chrome://extensions'); } catch {}
  }
  if (!t) return JSON.stringify({ ok: false, error: '没找到 chrome://extensions 页面，也没能自动打开；请先手动打开 chrome://extensions 再重试' });
  const s = await connect(t.ws);
  try {
    const r = await s.send('Runtime.evaluate', { expression: CDP_EXT_ERRORS_EVAL, awaitPromise: true, returnByValue: true }, 15000);
    if (r && r.exceptionDetails) return JSON.stringify({ ok: false, error: 'chrome://extensions 页执行失败：' + String((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || '').slice(0, 300) });
    const val = r && r.result && r.result.value;
    if (!val || val.ok !== true) return JSON.stringify({ ok: false, error: (val && val.error) || '读取扩展错误失败' });
    const want = String(args.extensionId || '').trim();
    let exts = Array.isArray(val.extensions) ? val.extensions : [];
    if (want) exts = exts.filter(e => e.id === want);
    const withErrors = exts.map(e => ({ id: e.id, name: e.name, state: e.state, version: e.version, errors: [...(e.runtimeErrors || []), ...(e.manifestErrors || [])] })).filter(e => e.errors.length);
    const list = args.all === true ? exts : withErrors;
    return JSON.stringify({ ok: true, total: exts.length, withErrors: withErrors.length, extensions: list, source: t.url.slice(0, 120) });
  } finally { try { s.close(); } catch {} }
}
class McpManager {
  constructor({ dataDir, runtimeDir, log }) {
    this.runtimeDir = runtimeDir;
    this.logDir = path.join(dataDir, 'mcp-logs');
    this.settingsFile = path.join(dataDir, 'mcp-settings.json');
    this.auditFile = path.join(dataDir, 'mcp-audit.jsonl');
    this.coldstartTemplateFile = path.join(dataDir, 'coldstart-template.txt');
    this.dataDir = dataDir;
    mkdirp(this.logDir);
    const managerLog = createRotatingLog(path.join(this.logDir, 'manager.log'), { maxBytes: 5 * 1024 * 1024, maxFiles: 5 });
    const _injectedLog = log || null;
    this.log = (msg) => {
      try { managerLog(new Date().toISOString() + ' ' + msg); } catch {}
      if (_injectedLog) { try { _injectedLog(msg); } catch {} }
    };
    this.gatewayLog = createRotatingLog(path.join(dataDir, 'logs', 'gateway.log'), { maxBytes: 5 * 1024 * 1024, maxFiles: 5 });
    this._gatewayGen = 0; this._gatewayUpSince = null; this._gwInflight = 0;
    this.statusProviders = null; // main.cjs 注入 { pelican: async () => snapshot, harvest: async () => status }，供 MCP resources 读取
    this.settings = { ...DEFAULT_SETTINGS };
    try { Object.assign(this.settings, JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'))); } catch {}
    // 旧设置里的服务器中转/桥端口字段直接丢弃，公网只走 CF
    delete this.settings.mode; delete this.settings.serverBaseUrl; delete this.settings.bridgePort;
    this.saveSettings({});
    this.internalTokenFile = path.join(dataDir, 'mcp-internal.key');
    this.internalToken = this._loadInternalToken(); // 仅网关->Windows-MCP 内部用；落盘复用，独立常驻服务在 App 重启后仍用同一 key
    this.tokenFile = path.join(dataDir, 'mcp-token.json'); // 单 token 复用：全工作台只有一个
    this.tokenState = this._loadTokenState(); // {token, exp, updatedAt}，exp=0 为永久
    this.audit = [];
    try {
      const lines = fs.readFileSync(this.auditFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-50);
      this.audit = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch {}
    this.approveHandler = null; this.activityHandler = null; // main 注入胶囊 start/end    // main.cjs 注入：async ({tool,summary}) => bool
    this.controlSession = new ControlSession({
      cleanup: (kind, reason) => this._releaseControlOwner(kind, reason),
      released: (kind, reason) => { try { this.activityHandler?.({ phase: 'release', kind, reason }); } catch {} },
    });
    this.wantRunning = false;
    this.gateway = null;
    this.gatewayReady = false;
    this.windows = null;
        this.cloudflared = null;
    this.windowsReady = false;
    this.browserReady = false;
    this.publicUrl = ''; this._cfUrl = '';
    this.cloudflaredLog = '';
    this.tsInfo = { installed:false, loggedIn:false, dnsName:'', port:0, running:false, error:'', checkedAt:0 };
    this.serverFile = path.join(dataDir, 'mcp-server.json');
    this.serverKey = ''; try { this.serverKey = String(JSON.parse(fs.readFileSync(this.serverFile,'utf8')).key || ''); } catch {}
    this.relay = null; this.relayConnected = false;
    this._tsProbing = null;
    this.lastError = '';
    this._starting = null;
    this._stopping = false;
    // 浏览器扩展桥状态（并入网关）
    this.extSocket = null;
    this.extReady = false;
    this.extInfo = null;
    this._extSeq = 0;
    this._extPending = new Map();
    // 防复发：四组件独立状态/失败原因/退避计数 + 看门狗
    this._comp = {
      gateway: { state: 'stopped', error: '', fails: 0, streak: 0, lastOk: 0 },
      windows: { state: 'stopped', error: '', fails: 0, streak: 0, lastOk: 0 },
      cloudflared: { state: 'stopped', error: '', fails: 0, streak: 0, lastOk: 0 },
      tailscale: { state: 'stopped', error: '', fails: 0, streak: 0, lastOk: 0 },
      server: { state: 'stopped', error: '', fails: 0, streak: 0, lastOk: 0 },
      browser: { state: 'stopped', error: '', fails: 0, streak: 0, lastOk: 0 },
    };
    this._compStarting = {};
    this._watchdog = null;
    this._wdBusy = false;
    this._windowsStartedAt = 0;
    this._cfStartedAt = 0;
    // 原子切换：settings.tunnelMode/publicUrl 只在新隧道验证成功后一起提交；
    // 切换中 _switchState 非空，冷启动包禁止生成，失败回滚到原方式原地址。
    this._switchState = null; // {from,to,startedAt}
    this._switchError = '';
    this._switchQueue = Promise.resolve();
    this._tunnelGen = 0;
    this._cfRateLimitedUntil = 0; // CF quick tunnel 429 冷却：落盘，重启不立刻重试续限流
    this._cfCooldownFile = path.join(dataDir, 'mcp-cf-cooldown.json');
    try { const c = JSON.parse(fs.readFileSync(this._cfCooldownFile, 'utf8')); if (Number(c.until) > Date.now()) this._cfRateLimitedUntil = Number(c.until); } catch {}
  }
  _urlMatchesMode(mode,url){
    url=String(url||'');
    if(mode==='tailscale') return /^https:\/\/[^/]+\.ts\.net(:\d+)?$/i.test(url);
    if(mode==='server') return !!url && url === String(this.settings.serverUrl||'').replace(/\/+$/,'');
    // CF：命名隧道（配置了隧道名+公网域名）时只认配置的公网域名；否则是快速隧道临时地址
    if(mode==='cf' && this.settings.cfTunnelName) return !!url && url === String(this.settings.cfPublicUrl||'').replace(/\/+$/,'');
    return /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(url);
  }
  _committedUrl(){ return this._urlMatchesMode(this.settings.tunnelMode,this.publicUrl)?this.publicUrl:''; }
  _saveCfCooldown(){ try { fs.writeFileSync(this._cfCooldownFile, JSON.stringify({ until: this._cfRateLimitedUntil || 0, at: Date.now() })); } catch {} }
  _healthOnce(url, viaProxy){
    return new Promise((resolve)=>{
      let done=false; const fin=v=>{if(!done){done=true;resolve(v);}};
      const target=url.replace(/\/+$/,'')+'/health?_='+Date.now();
      const check=(status,body)=>{ try{const a=body.indexOf('{'),b=body.lastIndexOf('}');fin(status===200&&a>=0&&b>a&&JSON.parse(body.slice(a,b+1)).ok===true);}catch{fin(false);} }; // 手动 TLS 路径响应是 chunked 编码，JSON 前后带块大小，必须抽出对象再解析
      try{
        if(!viaProxy){
          const req=https.get(target,{timeout:6000,headers:{'user-agent':'ArenaMcpSwitchVerify/1.0','cache-control':'no-cache'}},(res)=>{
            let body=''; res.on('data',c=>body+=c); res.on('end',()=>check(res.statusCode,body));
          });
          req.on('timeout',()=>{req.destroy();fin(false);}); req.on('error',()=>fin(false));
          return;
        }
        // 经本机代理出口（默认 FlClash 7890）从公网回连：Tailscale 本机 hairpin 通不等于云端能通，必须这样验
        const u=new URL(target); const host=u.hostname; const port=Number(u.port)||443;
        const sock=net.connect(7890,'127.0.0.1');
        sock.setTimeout(7000,()=>{sock.destroy();fin(false);});
        sock.on('error',()=>fin(false));
        sock.on('connect',()=>{ sock.write('CONNECT '+host+':'+port+' HTTP/1.1\r\nHost: '+host+':'+port+'\r\n\r\n'); });
        let buf=Buffer.alloc(0); let upgraded=false;
        sock.on('data',(d)=>{
          if(upgraded) return;
          buf=Buffer.concat([buf,d]);
          const idx=buf.indexOf('\r\n\r\n'); if(idx<0) return;
          if(!/^HTTP\/1\.[01] 200/.test(buf.slice(0,idx).toString())){ sock.destroy(); fin(false); return; }
          upgraded=true;
          const secure=tls.connect({socket:sock,servername:host},()=>{
            secure.write('GET '+u.pathname+u.search+' HTTP/1.1\r\nHost: '+u.host+'\r\nUser-Agent: ArenaMcpSwitchVerify/1.0\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n');
          });
          let body=''; secure.setTimeout(7000,()=>{secure.destroy();fin(false);});
          secure.on('data',c=>body+=c);
          secure.on('end',()=>{ const m=body.match(/^HTTP\/1\.[01] (\d+)/); const j=body.slice(body.indexOf('\r\n\r\n')+4); check(m?Number(m[1]):0,j); });
          secure.on('error',()=>fin(false));
        });
      }catch{fin(false);}
    });
  }
  async _verifyPublicHealth(url,timeoutMs=25000,mode=''){
    const deadline=Date.now()+timeoutMs;
    // tailscale：ts.net 的 Funnel 域名解析到公网入口 IP，本机直连走的就是公网路径，命中即证明云端可达；
    // 代理出口作为交叉验证（不同出口的回连），两条路任一通即算通，不因代理不通误杀切换。
    // 其余方式直连本身就经公网，同样任一通即可。
    const proxyUp = await this._portOpen(7890, 600).catch(()=>false);
    while(Date.now()<deadline){
      if(await this._healthOnce(url,false)) return true;
      if(proxyUp && await this._healthOnce(url,true)) return true;
      await sleep(1500);
    }
    return false;
  }
  saveSettings(patch = {}) {
    if(['authDirMode','authDir'].some(k=>k in patch&&patch[k]!==this.settings[k]))this.powerShellJobs?.close();
    const next = { ...this.settings, ...patch };
    delete next.mode; delete next.serverBaseUrl; delete next.bridgePort; delete next.serverKey; delete next.relayKey;
    next.gatewayPort = Math.max(1024, Math.min(65000, Number(next.gatewayPort) || 18800));
    next.windowsPort = Math.max(1024, Math.min(65000, Number(next.windowsPort) || 8765));
        next.browser = next.browser === 'chrome' ? 'chrome' : 'msedge';
        next.userDataDir = String(next.userDataDir || '').trim();
    next.browserMode = 'bridge';
    next.tunnelMode = ['tailscale','server'].includes(next.tunnelMode) ? next.tunnelMode : 'cf';
    next.serverUrl = String(next.serverUrl || '').trim().replace(/\/+$/, '');
    if (next.serverUrl && !/^https:\/\/[^\s/]+$/i.test(next.serverUrl)) next.serverUrl = '';
        next.profileDirName = String(next.profileDirName || 'Default').trim() || 'Default';
        if(next.authDuration==='24h')next.authDuration='1d'; if(next.authDuration==='session')next.authDuration='15m'; next.authDuration = ['15m','1h','1d','3d','7d','long'].includes(next.authDuration) ? next.authDuration : 'long';
    delete next.authScope; // 旧版授权范围字段忽略
    next.authDirMode = next.authDirMode === 'folder' ? 'folder' : 'all';
    next.authDir = String(next.authDir || '').trim();
    if (next.authDirMode === 'folder' && !next.authDir) next.authDirMode = 'all';
    next.authApproveDangerous = next.authApproveDangerous !== false;
    next.cfTunnelName = String(next.cfTunnelName || '').trim();
    next.cfPublicUrl = String(next.cfPublicUrl || '').trim().replace(/\/+$/, '');
    if (next.cfTunnelName && !/^https:\/\/[^\s/]+$/i.test(next.cfPublicUrl)) throw new Error('命名隧道需要同时填写 https:// 公网域名');
    this.settings = next;
    // 授权设置保存即作用于单 token：按所选时长从保存时刻重新计时（续期不用重发包）
    if (['authDuration','authDirMode','authDir','authApproveDangerous'].some(k => k in patch)) this._retimeToken();
    const tmp = this.settingsFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, this.settingsFile);
    return { ...next };
  }
  _logFile(name) { return path.join(this.logDir, name); }
  _openLog(file) { try { return fs.openSync(file, 'a'); } catch { return 'ignore'; } }
  _audit(entry) {
    const e = { time: new Date().toISOString(), ...entry };
    this.audit.push(e);
    if (this.audit.length > 50) this.audit = this.audit.slice(-50);
    try { fs.appendFileSync(this.auditFile, JSON.stringify(e) + '\n'); } catch {}
    return e;
  }
  _loadTokenState() {
    try {
      const s = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
      if (s && /^mcp_[0-9a-f]{36}$/.test(String(s.token || ''))) {
        return { token: s.token, exp: Number(s.exp) || 0, updatedAt: Number(s.updatedAt) || 0 };
      }
    } catch {}
    const ms = DURATION_MS[this.settings.authDuration] || 0;
    const state = { token: 'mcp_' + crypto.randomBytes(18).toString('hex'), exp: ms ? Date.now() + ms : 0, updatedAt: Date.now() };
    this.tokenState = state; this._saveTokenState();
    return state;
  }
  _saveTokenState() {
    if (!this.tokenState) return;
    const tmp = this.tokenFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.tokenState), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.tokenFile);
    try { fs.chmodSync(this.tokenFile, 0o600); } catch {}
    try { execFile('icacls', [this.tokenFile, '/inheritance:r', '/grant:r', (process.env.USERNAME || '') + ':F'], () => {}); } catch {}
  }
  // 网关 -> Windows-MCP 的内部 key：落盘复用（独立常驻服务跨 App 重启保持同一 key）
  _loadInternalToken() {
    try {
      const s = fs.readFileSync(this.internalTokenFile, 'utf8').trim();
      if (/^mcp_[0-9a-f]{36}$/.test(s)) return s;
    } catch {}
    const tok = 'mcp_' + crypto.randomBytes(18).toString('hex');
    try {
      const tmp = this.internalTokenFile + '.tmp';
      fs.writeFileSync(tmp, tok, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.internalTokenFile);
      try { fs.chmodSync(this.internalTokenFile, 0o600); } catch {}
      try { execFile('icacls', [this.internalTokenFile, '/inheritance:r', '/grant:r', (process.env.USERNAME || '') + ':F'], () => {}); } catch {}
    } catch {}
    return tok;
  }
  _retimeToken() {
    if (!this.tokenState) return;
    const ms = DURATION_MS[this.settings.authDuration] || 0;
    this.tokenState.exp = ms ? Date.now() + ms : 0;
    this.tokenState.updatedAt = Date.now();
    this._saveTokenState();
  }
  issueToken() {
    // 单 token 复用：每次发/复制冷启动包都带同一个，不再积累
    const s = this.settings;
    return { token: this.tokenState.token, duration: s.authDuration, dirMode: s.authDirMode, dir: s.authDir,
      approveDangerous: s.authApproveDangerous, created: this.tokenState.updatedAt, exp: this.tokenState.exp };
  }
  revokeTokens() {
    this.powerShellJobs?.close();
    // 吊销 = 换新 token 值，旧冷启动包全部失效；新 token 按当前时长重新计时
    this.tokenState = { token: 'mcp_' + crypto.randomBytes(18).toString('hex'), exp: 0, updatedAt: Date.now() };
    this._retimeToken();
    this._audit({ tool: '(revoke-token)', result: 'rotated' });
    return 1;
  }
  _authRecord(req) {
    const auth = String(req.headers.authorization || '');
    const key = String(req.headers['x-api-key'] || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : key;
    if (!token || !this.tokenState) return null;
    const a = Buffer.from(token), b = Buffer.from(this.tokenState.token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (this.tokenState.exp && Date.now() > this.tokenState.exp) return null; // 过期不删，重选时长保存即可续期
    const s = this.settings;
    return { duration: s.authDuration, dirMode: s.authDirMode, dir: s.authDir, approveDangerous: s.authApproveDangerous, exp: this.tokenState.exp };
  }
  // 返回 {ok} 或 {ok:false, reason}；需要审批时走 approveHandler
  async _authorizeTool(rec, name, args) {
    if(this.workspaceGate?.()&&!['ControlStatus','PowerShellJob','gateway_status'].includes(name))return {ok:false,reason:this.workspaceGate()};
    if (!name) return { ok: true };
    if (rec.dirMode === 'folder' && (name === 'FileSystem' || name === 'file_replace')) {
      const paths = extractPaths(args);
      if (!paths.length) return { ok: false, reason: '目录受限授权：FileSystem 必须带明确路径' };
      for (const p of paths) {
        if (!isPathInside(p, rec.dir)) return { ok: false, reason: '目录受限授权：路径不在允许目录内：' + p };
      }
    }
    const dangerous = DANGEROUS_TOOLS.has(name) || isDeleteCall(name, args)
      || (rec.dirMode === 'folder' && name === 'PowerShell');
    if (dangerous) {
      if (!rec.approveDangerous) {
        if (rec.dirMode === 'folder' && name === 'PowerShell') {
          return { ok: false, reason: '目录受限授权且未开审批：PowerShell 被禁用' };
        }
        return { ok: true, approved: 'auto' };
      }
      if (!this.approveHandler) return { ok: false, reason: '高危工具需要本机审批，但审批通道未就绪：' + name };
      const summary = name === 'PowerShell'
        ? String((args && (args.command || args.script || args.cmd)) || '').slice(0, 300)
        : JSON.stringify(args || {}).slice(0, 300);
      let approved = false;
      try {
        approved = await Promise.race([
          this.approveHandler({ tool: name, summary }),
          sleep(60000).then(() => false),
        ]);
      } catch { approved = false; }
      if (!approved) return { ok: false, reason: '本机未批准高危工具调用：' + name, approved: false };
      return { ok: true, approved: true };
    }
    return { ok: true };
  }
  // ---- CDP 直连浏览器工具（this-free，deps 可注入；无 CDP 环境返回 JSON 错误而不是抛异常）----
  async _cdpBrowserTool(name, args = {}, deps = {}) {
    const listTargets = deps.listTargets || cdpListTargets;
    const connect = deps.connect || openCdpSocket;
    const base = String(args.cdpUrl || process.env.ARENA_DESKTOP_CDP_URL || '').trim();
    if (!base) {
      return JSON.stringify({ ok: false, error: '未配置浏览器 CDP：给 Chrome/Edge 启动参数加 --remote-debugging-port=9222（仅回环），并设置环境变量 ARENA_DESKTOP_CDP_URL=http://127.0.0.1:9222 后重启工作台' });
    }
    let targets;
    try { targets = await listTargets(base); }
    catch (e) {
      return JSON.stringify({ ok: false, error: '连不上浏览器 CDP（' + base + '）：' + String((e && e.message) || e), hint: '确认 Chrome/Edge 是以 --remote-debugging-port=9222 启动，且端口与 ARENA_DESKTOP_CDP_URL 一致' });
    }
    if (!Array.isArray(targets)) targets = [];
    if (!targets.length && name !== 'browser_ext_errors') return JSON.stringify({ ok: false, error: '浏览器 CDP 没有可用的 target' });
    try {
      if (name === 'browser_ext_reload') return await cdpExtReload(targets, args, connect);
      if (name === 'browser_console_read') return await cdpConsoleRead(targets, args, connect);
      if (name === 'browser_dom_pierce') return await cdpDomPierce(targets, args, connect);
      if (name === 'browser_real_input') return await cdpRealInput(targets, args, connect);
      if (name === 'browser_ext_errors') return await cdpExtErrors(targets, args, connect, deps.openTarget || ((url) => cdpOpenTarget(base, url)));
      return JSON.stringify({ ok: false, error: 'unknown CDP browser tool: ' + name });
    } catch (e) {
      return JSON.stringify({ ok: false, error: String((e && e.message) || e) });
    }
  }
  // ---- Arena 网关自有工具实现（this-free，便于单测）----
  async _callGatewayTool(name, args) {
    if(name==='PowerShell'||name==='PowerShellJob'){
      this.powerShellJobs ||= new PowerShellJobs();
      const owner=crypto.createHash('sha256').update(JSON.stringify([this.tokenState.token,this.settings.authDirMode,this.settings.authDir])).digest('hex');
      return JSON.stringify(name==='PowerShell'?await this.powerShellJobs.run(args,owner,this.tokenState.exp):this.powerShellJobs.read(args,owner));
    }
    if (name === 'gateway_status') return JSON.stringify(this._gatewayStatus());
    const m = { file_replace: '_gwFileReplace', process_list: '_gwProcessList', log_tail: '_gwLogTail' }[name];
    if (!m) throw new Error('unknown gateway tool: ' + name);
    return McpManager.prototype[m](args || {}); // this-free，便于单测与热修
  }
  _gatewayStatus() {
    const comp = {};
    for (const [k, v] of Object.entries(this._comp || {})) comp[k] = { state: v.state, streak: v.streak, error: v.error || '' };
    const svcPid = typeof this._windowsServicePid === 'function' ? this._windowsServicePid() : null;
    return {
      ok: true, at: new Date().toISOString(),
      gateway: { ready: !!this.gatewayReady, port: this.settings.gatewayPort, generation: this._gatewayGen || 0, upSince: this._gatewayUpSince || null },
      windows: { ready: !!this.windowsReady, port: this.settings.windowsPort, pid: (this.windows && this.windows.pid) || null,
        standalone: typeof this._windowsStandaloneEnabled === 'function' && this._windowsStandaloneEnabled(),
        supervisorPid: svcPid && svcPid.supervisor ? svcPid.supervisor : null },
      browser: { extReady: !!this.extReady, extInfo: this.extInfo || null, extBrowser: this.extBrowser || null, extSocket: !!this.extSocket,
        pendingExt: this._extPending ? this._extPending.size : 0, expectedVersion: BROWSER_BRIDGE_VERSION },
      tunnel: { mode: this.settings.tunnelMode, publicUrl: (this._committedUrl && this._committedUrl()) || this.publicUrl || '',
        switching: this._switchState ? { from: this._switchState.from, to: this._switchState.to } : null },
      connections: { inflightHttp: this._gwInflight || 0, controlOwner: this.controlSession ? this.controlSession.owner : null, wantRunning: !!this.wantRunning },
      components: comp,
    };
  }
  _gwFileReplace(args) {
    const p = String(args.path || '');
    const oldStr = typeof args.old === 'string' ? args.old : null;
    const newStr = typeof args.new === 'string' ? args.new : null;
    if (!p || oldStr === null || newStr === null) throw new Error('需要 path/old/new 三个参数');
    if (!oldStr) throw new Error('old 不能为空串');
    let text = fs.readFileSync(p, 'utf8');
    const hadBom = text.charCodeAt(0) === 0xFEFF;
    if (hadBom) text = text.slice(1);
    const count = text.split(oldStr).length - 1;
    if (count === 0) {
      if (text.includes(newStr)) return JSON.stringify({ ok: true, alreadyApplied: true, replaced: 0, bomRemoved: hadBom, newLen: Buffer.byteLength(text, 'utf8') });
      throw new Error('old 在文件中出现 0 次（未写盘）：' + p);
    }
    const ec = Number(args.expectCount);
    if (Number.isFinite(ec) && ec !== count) throw new Error('出现次数 ' + count + ' 与 expectCount ' + ec + ' 不符（未写盘）：' + p);
    const out = text.split(oldStr).join(newStr);
    fs.writeFileSync(p, out, 'utf8'); // Node utf8 = 无 BOM
    return JSON.stringify({ ok: true, replaced: count, bomRemoved: hadBom, newLen: Buffer.byteLength(out, 'utf8') });
  }
  _gwProcessList(args) {
    const lim = Math.max(1, Math.min(500, Number(args.limit) || 100));
    const ps = 'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress -Depth 2';
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 15000 }, (err, stdout) => {
        if (err) return resolve(JSON.stringify({ ok: false, error: String(err.message || err), processes: [] }));
        let arr = [];
        try { const j = JSON.parse(stdout); arr = Array.isArray(j) ? j : [j]; }
        catch (e) { return resolve(JSON.stringify({ ok: false, error: 'parse: ' + (e.message || e), raw: String(stdout).slice(0, 400), processes: [] })); }
        const f = String(args.filter || '').toLowerCase();
        if (f) arr = arr.filter(x => (String(x.Name || '') + ' ' + String(x.CommandLine || '')).toLowerCase().includes(f));
        const out = arr.slice(0, lim).map(x => ({ pid: x.ProcessId, name: x.Name, cmd: String(x.CommandLine || '').slice(0, 300) }));
        resolve(JSON.stringify({ ok: true, total: arr.length, returned: out.length, processes: out }));
      });
    });
  }
  _gwLogTail(args) {
    const n = Math.max(1, Math.min(2000, Number(args.lines) || 200));
    let p = String(args.path || '');
    if (!p) throw new Error('需要 path');
    p = p.replace(/%([^%]+)%/g, (m0, k) => (process.env[k] !== undefined ? process.env[k] : m0));
    let buf;
    try { buf = fs.readFileSync(p); }
    catch (e) { return JSON.stringify({ ok: false, path: p, error: String(e.message || e), lines: [] }); }
    const truncated = buf.length > 8 * 1024 * 1024;
    if (truncated) buf = buf.slice(buf.length - 8 * 1024 * 1024);
    const all = buf.toString('utf8').split(/\r?\n/);
    while (all.length && all[all.length - 1] === '') all.pop();
    const out = all.slice(-n);
    return JSON.stringify({ ok: true, path: p, returned: out.length, truncated, lines: out });
  }
  // tools/list 转发后端并合并 GATEWAY_TOOLS；任何失败返回 null（调用方原样透传）
  // 转发一次 RPC 到 windows 后端，用 mutate(j) 改响应；任何失败返回 null（调用方原样透传）
  _windowsRpcMerged(rest, headers, rawBody, mutate) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      const upstream = http.request({ host: '127.0.0.1', port: this.settings.windowsPort, method: 'POST', path: rest, headers }, (up) => {
        const chunks = [];
        up.on('data', (c) => chunks.push(c));
        up.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            const m = raw.match(/^data:\s*(\{.*\})\s*$/m) || raw.match(/^\s*(\{.*\})\s*$/);
            if (!m) return done(null);
            const j = JSON.parse(m[1]);
            if (!mutate(j)) return done(null);
            done(j);
          } catch { done(null); }
        });
        up.once('error', () => done(null));
      });
      upstream.setTimeout(8000, () => { upstream.destroy(); done(null); });
      upstream.on('error', () => done(null));
      upstream.end(rawBody);
    });
  }
  // tools/list 转发后端并合并 GATEWAY_TOOLS；任何失败返回 null（调用方原样透传）
  _windowsToolsMerged(rest, headers, rawBody) {
    return this._windowsRpcMerged(rest, headers, rawBody, (j) => {
      const tools = j && j.result && Array.isArray(j.result.tools) ? j.result.tools : null;
      if (!tools) return false;
      for (const gt of GATEWAY_TOOLS) { const i=tools.findIndex(t=>t.name===gt.name);if(i>=0)tools[i]=gt;else tools.push(gt); }
      j.result.tools = tools;
      return true;
    });
  }
  // initialize 响应里补上 resources 能力，让 MCP 客户端知道可以列/读运行状态资源
  _windowsInitMerged(rest, headers, rawBody) {
    return this._windowsRpcMerged(rest, headers, rawBody, (j) => {
      if (!j || !j.result) return false;
      j.result.capabilities = j.result.capabilities || {};
      j.result.capabilities.resources = { listChanged: false, subscribe: false };
      return true;
    });
  }
  _mcpResources() {
    return [
      { uri: 'arena://pelican/status', name: '鹈鹕自动测试运行状态', description: '鹈鹕自动测试(pelican)当前/最近一次运行状态 JSON 快照', mimeType: 'application/json' },
      { uri: 'arena://harvest/status', name: '指纹连抽运行状态', description: '指纹连抽(harvest)当前/最近一次运行状态 JSON 快照', mimeType: 'application/json' },
    ];
  }
  async _gwResourceRead(uri) {
    const p = this.statusProviders || {};
    let data;
    if (uri === 'arena://pelican/status') {
      data = typeof p.pelican === 'function' ? await p.pelican() : { ok: false, error: '未接入 pelican 状态提供器（仅桌面工作台可用）' };
    } else if (uri === 'arena://harvest/status') {
      data = typeof p.harvest === 'function' ? await p.harvest() : { ok: false, error: '未接入 harvest 状态提供器（仅桌面工作台可用）' };
    } else {
      return null;
    }
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }] };
  }
  _uvEnv() {
    return {
      ...process.env,
      UV_PYTHON_INSTALL_DIR: path.join(this.runtimeDir, 'python'),
      UV_TOOL_DIR: path.join(this.runtimeDir, 'tools'),
      UV_TOOL_BIN_DIR: path.join(this.runtimeDir, 'bin'),
      UV_CACHE_DIR: path.join(this.runtimeDir, 'cache'),
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    };
  }
  _windowsControl(release = false) {
    const data = JSON.stringify({ jsonrpc: '2.0', id: 'arena-control', method: 'tools/call', params: { name: 'ControlStatus', arguments: { release } } });
    return new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: this.settings.windowsPort, path: '/mcp', method: 'POST', headers: {
        Authorization: 'Bearer ' + this.internalToken, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(data),
      } }, response => {
        let raw = '';
        response.on('data', chunk => { raw += chunk; if (raw.length > 131072) request.destroy(new Error('Invalid control response')); });
        response.on('error', reject);
        response.on('end', () => {
          try {
            if (response.statusCode !== 200) throw new Error('Control service HTTP ' + response.statusCode);
            const line = raw.split(/\r?\n/).find(v => v.startsWith('data:'));
            const reply = JSON.parse(line ? line.slice(5).trim() : raw);
            if (reply.error || reply.result?.isError) throw new Error('Control service rejected release');
            const result = reply.result;
            const state = result?.structuredContent || JSON.parse(result?.content?.find(v => v.type === 'text')?.text || '{}');
            if (!state.state) throw new Error('Control status missing');
            if (release && state.state === 'ai') throw new Error('Desktop control was not released');
            resolve(state);
          } catch (error) { reject(error); }
        });
      });
      request.setTimeout(2500, () => request.destroy(new Error('Control service timeout')));
      request.on('error', reject); request.end(data);
    });
  }
  async _releaseControlOwner(kind) {
    clearInterval(this._controlPoll); this._controlPoll = null;
    if (kind === 'desktop') {
      if (this.windowsReady) await this._windowsControl(true);
      else await this._restoreDesktopPointer();
    } else if (this.extReady) {
      await this._sendExt('control.release', {}, 4000);
    } else {
      // Each page also has its own lease watchdog when its extension disappears.
      await sleep(3000);
    }
  }
  _restoreDesktopPointer() {
    const root = path.join(this.runtimeDir, 'python');
    const folder = fs.readdirSync(root).find(name => name.startsWith('cpython-') && fs.existsSync(path.join(root, name, 'python.exe')));
    if (!folder) return Promise.reject(new Error('Python runtime unavailable for pointer recovery'));
    return new Promise((resolve, reject) => {
      execFile(path.join(root, folder, 'python.exe'), [path.join(__dirname, 'ai-cursor.py'), '--restore'], { windowsHide: true, timeout: 4000 }, error => error ? reject(error) : resolve());
    });
  }
  _watchControlInput() {
    if (this._controlPoll) return;
    this._controlPoll = setInterval(async () => {
      if (this._controlProbeBusy || this.controlSession.owner !== 'desktop' || !this.windowsReady) return;
      this._controlProbeBusy = true;
      try {
        const status = await this._windowsControl(false);
        if (['user', 'takeover_pending', 'unavailable'].includes(status.state)) await this.controlSession.release('human-or-fault', true);
      } catch (error) { this.log('control status unavailable: ' + error.message); }
      finally { this._controlProbeBusy = false; }
    }, 350);
    this._controlPoll.unref?.();
  }
  async _waitPort(port, timeoutMs = 30000, child = null) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (this._stopping) throw new Error('已停止');
      if (child && child.exitCode !== null) throw new Error('进程提前退出（code ' + child.exitCode + '）');
      const ok = await new Promise((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
        s.on('error', () => resolve(false));
        s.setTimeout(500, () => { s.destroy(); resolve(false); });
      });
      if (ok) return true;
      await sleep(300);
    }
    throw new Error('端口等待超时：' + port);
  }
  // ---------- 浏览器扩展桥（并入网关） ----------
  _sendExt(action, cmd = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!this.extSocket || this.extSocket.destroyed) return reject(new Error('browser extension not connected'));
      const id = 'r' + (++this._extSeq);
      const timer = setTimeout(() => { this._extPending.delete(id); reject(new Error('extension timeout: ' + action)); }, timeoutMs);
      this._extPending.set(id, { resolve, reject, timer });
      try { wsSendText(this.extSocket, JSON.stringify({ id, action, cmd })); }
      catch (e) { clearTimeout(timer); this._extPending.delete(id); reject(e); }
    });
  }
  _handleExtUpgrade(req, socket) {
    const local=['127.0.0.1','::1','::ffff:127.0.0.1'].includes(socket.remoteAddress);
    if (!local || req.url!=='/ext' || !/^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin||'') ||
        !/^127\.0\.0\.1:\d+$/.test(req.headers.host||'') || !req.headers['sec-websocket-key']) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy(); return;
    }
    const accept = crypto.createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket._arenaBrowser = /Edg\//.test(req.headers['user-agent'] || '') ? 'edge' : (/Chrome\//.test(req.headers['user-agent'] || '') ? 'chrome' : null);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if(!masked || !Number.isSafeInteger(len) || len>32*1024*1024){socket.destroy();return;}
        const maskLen = 4;
        if (buf.length < off + maskLen + len) return;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        let payload = buf.subarray(off + maskLen, off + maskLen + len);
        if (masked) { payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]; }
        buf = buf.subarray(off + maskLen + len);
        if (opcode === 0x8) { socket.destroy(); return; }
        if (opcode !== 0x1) continue;
        let msg; try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
        if(!msg || typeof msg!=='object')continue;
        if (msg.t === 'hello') {
          if(msg.agent!=='arena-bridge'||this.extSocket===socket)continue;
          this.extSocket = socket; this.extReady = true; this.extInfo = msg.agent || 'browser'; this.extBrowser = (msg.browser === 'edge' || msg.browser === 'chrome') ? msg.browser : (socket._arenaBrowser || null);
          for (const [id, p] of this._extPending) { clearTimeout(p.timer); p.reject(new Error('扩展重连，请求已取消')); }
          this._extPending.clear();
          if(Number(msg.v)!==BROWSER_BRIDGE_VERSION && !this.extVersionChecked){
            this.extVersionChecked=true;
            this._sendExt('version').then(v=>{
              if(this.extSocket===socket&&Number(v)!==BROWSER_BRIDGE_VERSION)return this._sendExt('reload');
            }).catch(()=>{});
          }
          continue;
        }
        if(this.extSocket!==socket)continue;
        if (msg.t === 'control.interrupted') {
          this.controlSession?.release('human-input', true).catch(error => this.log('control release failed: ' + error.message));
          continue;
        }
        const p = this._extPending.get(msg.id);
        if (p) {
          this._extPending.delete(msg.id); clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.data); else p.reject(new Error(msg.error || '扩展执行失败'));
        }
      }
    });
    socket.on('close', () => {
      if(this.extSocket!==socket)return;
      { this.extSocket = null; this.extReady = false; this.extInfo = null; this.extBrowser = null; }
      if (this.controlSession?.owner === 'browser') this.controlSession.release('extension-disconnected', true).catch(error => this.log('control release failed: ' + error.message));
      for (const [id, p] of this._extPending) { clearTimeout(p.timer); p.reject(new Error('扩展已断开')); }
      this._extPending.clear();
    });
    socket.on('error', () => {});
  }
  _fmtOut(v) { if (v == null) return ''; if (typeof v === 'string') return v; if (typeof v.text === 'string') return v.text; try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); } }
  async _callBrowserTool(name, a = {}) {
    if (CDP_BROWSER_TOOLS.has(name)) return this._cdpBrowserTool(name, a);
    if (name === 'browser_status') {
      return 'extReady=' + this.extReady + ' agent=' + (this.extInfo || 'none')
        + ' ws=ws://127.0.0.1:' + this.settings.gatewayPort + '/ext';
    }
    if (name === 'browser_tabs') {
      const action = a.action || 'list';
      if (action === 'list') {
        const tabs = await this._sendExt('tabs.list');
        return '### Result\n' + (tabs || []).map((t, i) =>
          `- ${i}: ${t.title || '(untitled)'} (${t.url})${t.active ? ' [active]' : ''}${t.group ? ' [group=' + t.group + ']' : ''} tabId=${t.tabId}`).join('\n');
      }
      if (action === 'new') {
        const r = await this._sendExt('tabs.new', { url: a.url || 'about:blank', incognito: !!a.incognito, task:a.task, taskId:a.taskId, icon:a.icon, color:a.color }, 45000);
        return '### Result\n- created tabId=' + r.tabId + ' ' + (a.url || 'about:blank') + (r.group ? '\n- group=' + r.group.name : '');
      }
      if (action === 'close') { await this._sendExt('tabs.close', { tabId: Number(a.tabId) }); return '### Result\n- closed tabId=' + a.tabId; }
      if (action === 'activate') {
        if (!Number.isInteger(a.tabId) || a.tabId <= 0) throw new Error('activate requires a valid tabId');
        await this._sendExt('tabs.activate', { tabId: a.tabId });
        return '### Result\n- activated tabId=' + a.tabId;
      }
      if (action === 'group') {
        const r = await this._sendExt('tabs.group', { tabIds: a.tabIds || [Number(a.tabId)], name: a.name, color: a.color, task:a.task, taskId:a.taskId, icon:a.icon });
        return '### Result\n- groupId=' + r.groupId + ' name=' + (r.name || a.name || 'Arena');
      }
      throw new Error('bad tabs action: ' + action);
    }
    if (name === 'browser_navigate') {
      let tabId = a.tabId;
      if (!tabId) {
        const created = await this._sendExt('tabs.new', { url: a.url, task:a.task, taskId:a.taskId, icon:a.icon, color:a.color }, 45000);
        const text = await this._sendExt('read', { tabId: Number(created.tabId) }).catch(() => '');
        return '### Page\n- URL: ' + a.url + '\n- tabId: ' + created.tabId + '（新标签，已自动分组）\n### Text\n' + this._fmtOut(text).slice(0, 4000);
      }
      await this._sendExt('navigate', { tabId: Number(tabId), url: a.url }, 45000);
      const text = await this._sendExt('read', { tabId: Number(tabId) }).catch(() => '');
      return '### Page\n- URL: ' + a.url + '\n- tabId: ' + tabId + '\n### Text\n' + this._fmtOut(text).slice(0, 4000);
    }
    if (name === 'browser_move' || (name === 'browser_click' && (a.x !== undefined || a.y !== undefined))) {
      if (a.selector || !Number.isInteger(a.tabId) || a.tabId <= 0 || !Number.isFinite(a.x) || !Number.isFinite(a.y) || a.x < 0 || a.y < 0) throw new Error('Provide tabId and valid viewport x/y coordinates without a selector');
      if (a.path !== undefined && !['auto','straight','arc'].includes(a.path)) throw new Error('Invalid pointer path');
      return '### Ran\n' + this._fmtOut(await this._sendExt('pointer', { tabId: a.tabId, type: name === 'browser_click' ? 'click' : 'move', x: a.x, y: a.y, path: a.path || 'auto' }));
    }
    if (name === 'browser_click') return '### Ran\n' + this._fmtOut(await this._sendExt('act', { action: 'click', tabId: a.tabId, selector: a.selector }));
    if (name === 'browser_type') return '### Ran\n' + this._fmtOut(await this._sendExt('act', { action: 'type', tabId: a.tabId, selector: a.selector, text: a.text }));
    if (name === 'browser_press_key') return '### Ran\n' + this._fmtOut(await this._sendExt('act', { action: 'press', tabId: a.tabId, key: a.key }));
    if (name === 'browser_scroll') return '### Ran\n' + this._fmtOut(await this._sendExt('act', { action: 'scroll', tabId: a.tabId, text: String(a.pixels || 600) }));
    if (name === 'browser_read') return '### Text\n' + this._fmtOut(await this._sendExt('read', { tabId: a.tabId })).slice(0, 8000);
    if (name === 'browser_evaluate') return '### Result\n' + JSON.stringify(await this._sendExt('act', { action: 'eval', tabId: a.tabId, selector: a.expression }));
    if (name === 'browser_take_screenshot') {
      const b64 = await this._sendExt('shot', { tabId: a.tabId }, 45000);
      return '### Screenshot (PNG base64)\n' + String(b64 || '').slice(0, 200000);
    }
    throw new Error('unknown tool: ' + name);
  }
  async startGateway() {
    if (this.gatewayReady) { this._compOk('gateway'); return; }
    if (this.gateway) { try { this.gateway.close(); } catch {} this.gateway = null; }
    const port = this.settings.gatewayPort;
    const makeServer = () => {
      const srv = http.createServer((req, res) => { this._handleGateway(req, res); });
      srv.on('upgrade', (req, socket) => this._handleExtUpgrade(req, socket));
      srv.on('close', () => {
        if (this.gateway === srv && this.gatewayReady) {
          this.gatewayReady = false; this.browserReady = false;
          if (this.wantRunning && !this._stopping) {
            this._compFail('gateway', new Error('gateway server closed unexpectedly'));
            this._scheduleRestart('gateway');
          }
        }
      });
      return srv;
    };
    this._comp.gateway.state = 'starting';
    for (let attempt = 0; ; attempt++) {
      this.gateway = makeServer();
      try {
        await new Promise((resolve, reject) => {
          this.gateway.once('error', reject);
          this.gateway.listen(port, '127.0.0.1', () => { this.gatewayReady = true; resolve(); });
        });
        break;
      } catch (e) {
        if (e && e.code === 'EADDRINUSE' && attempt < 8) {
          this._compLog('gateway', 'port in use, retry', String(attempt + 1));
          await new Promise(r => setTimeout(r, 750));
          continue;
        }
        this.gatewayReady = false;
        this._compFail('gateway', e && e.code === 'EADDRINUSE' ? new Error('网关端口 ' + port + ' 被其他程序占用（不是 Arena 的进程，未误杀）') : e);
        throw e;
      }
    }
    this.browserReady = true;
    this._gatewayGen = (this._gatewayGen || 0) + 1;
    this._gatewayUpSince = new Date().toISOString();
    this._compOk('gateway');
    this._compLog('gateway', 'listening', '127.0.0.1:' + port);
    this.gatewayLog(new Date().toISOString() + ' gateway listening 127.0.0.1:' + port + ' gen=' + this._gatewayGen);
  }
  _sendSse(res, obj, extraHeaders = {}) {
    const payload = 'event: message\ndata: ' + JSON.stringify(obj) + '\n\n';
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      'Content-Length': Buffer.byteLength(payload), ...extraHeaders,
    });
    res.end(payload);
  }
  async _handleGateway(req, res) {
    let finishControl = null;
    let controlFailed = false;
    let requestId = null;
    let controlCancelled = false;
    const onDisconnect = () => {
      if (res.writableFinished) return;
      controlCancelled = true;
      if (finishControl) this.controlSession.release('client-disconnected', true).catch(error => this.log('control release failed: ' + error.message));
    };
    res.once('close', onDisconnect);
    const gwStart = Date.now();
    this._gwInflight = (this._gwInflight || 0) + 1;
    let gwDone = false;
    const gwFinish = () => {
      if (gwDone) return;
      gwDone = true;
      this._gwInflight = Math.max(0, (this._gwInflight || 1) - 1);
      try {
        const tool = res.__gwTool ? ' tool=' + res.__gwTool : '';
        this.gatewayLog(new Date().toISOString() + ' ' + (req.method || '?') + ' ' + String(req.url || '') + ' -> ' + res.statusCode + tool + ' ' + (Date.now() - gwStart) + 'ms');
      } catch {}
    };
    res.once('finish', gwFinish);
    res.once('close', gwFinish);
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true, extReady: this.extReady, extInfo: this.extInfo, extBrowser: this.extBrowser || null,
          gatewayPort: this.settings.gatewayPort, browserMode: this.settings.browserMode,
          windowsReady: this.windowsReady, tunnel: !!this.publicUrl,
        }));
      }
      const isWindows = u.pathname === '/windows' || u.pathname.startsWith('/windows/');
      const isBrowser = u.pathname === '/browser' || u.pathname.startsWith('/browser/')
        ;
      if (!isWindows && !isBrowser) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'not found' }));
      }
      const rec = this._authRecord(req);
      if (!rec) {
        this._audit({ tool: '(auth)', path: u.pathname, result: '401 unauthorized/expired/revoked' });
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'unauthorized: token 无效、已过期或已被吊销' }));
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks);
      let body = {};
      try { body = JSON.parse(rawBody.toString('utf8') || '{}'); } catch {}
      requestId = body.id ?? null;
      const isToolCall = body.method === 'tools/call';
      const toolName = isToolCall && body.params ? body.params.name : null;
      if (toolName) res.__gwTool = String(toolName).slice(0, 80);
      const toolArgs = isToolCall && body.params ? body.params.arguments : null;
      if (isToolCall) {
        const verdict = await this._authorizeTool(rec, toolName, toolArgs);
        if (!verdict.ok) {
          this._audit({ tool: toolName, result: 'denied: ' + verdict.reason, approved: verdict.approved });
          return this._sendSse(res, { jsonrpc: '2.0', id: body.id, error: { code: -32001, message: verdict.reason } });
        }
        var approvedFlag = verdict.approved;
        if(res.destroyed || (this.workspaceGate?.()&&!['ControlStatus','PowerShellJob','gateway_status'].includes(toolName)) || JSON.stringify(this._authRecord(req))!==JSON.stringify(rec)) {
          return this._sendSse(res,{jsonrpc:'2.0',id:body.id,error:{code:-32001,message:'Authorization changed or client disconnected while awaiting approval'}});
        }
        if (toolName === 'ControlStatus' && toolArgs?.release) await this.controlSession.release('explicit-release', true);
        if (needsControlSession(toolName, toolArgs)) {
          const kind = isBrowser ? 'browser' : 'desktop';
          finishControl = await this.controlSession.acquire(kind, () => controlCancelled || res.destroyed);
          if (!this._authRecord(req)) throw new Error('Authorization expired while waiting for control');
          this._watchControlInput();
        }
        const activity = this.activityHandler;
        if (finishControl && activity) {
          let ended = false;
          const endActivity = () => {
            if (ended) return;
            ended = true;
            try { activity({ phase: 'end', tool: toolName }); } catch {}
          };
          res.once('finish', endActivity);
          res.once('close', endActivity);
          try { activity({ phase: 'start', tool: toolName, args: toolArgs }); } catch {}
        }
      }
      // 浏览器桥：内部处理
      if (isBrowser) {
        if (body.method === 'initialize') {
          const sid = crypto.randomBytes(12).toString('hex');
          return this._sendSse(res, {
            jsonrpc: '2.0', id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'arena-browser-extension', version: '2.0.0' } },
          }, { 'mcp-session-id': sid });
        }
        if (body.method === 'tools/list') {
          return this._sendSse(res, { jsonrpc: '2.0', id: body.id, result: { tools: BROWSER_TOOLS } });
        }
        if (body.method === 'tools/call') {
          try {
            const text = await this._callBrowserTool(toolName, toolArgs || {});
            this._audit({ tool: toolName, result: 'ok', approved: approvedFlag });
            return this._sendSse(res, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }] } });
          } catch (e) {
            controlFailed = true;
            this._audit({ tool: toolName, result: 'error: ' + String(e.message || e).slice(0, 160), approved: approvedFlag });
            return this._sendSse(res, { jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: 'ERROR: ' + String(e.message || e) }] } });
          }
        }
        if (body.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
        return this._sendSse(res, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found: ' + body.method } });
      }
      // 走到这里一定是 /windows/*（/browser/* 上面已全部 return，其他路径 404）
      const backendPort = this.settings.windowsPort;
      const rest = u.pathname.slice('/windows'.length) || '/mcp';
      const headers = { ...req.headers };
      headers.host = '127.0.0.1:' + backendPort;
      headers.authorization = 'Bearer ' + this.internalToken;
      delete headers['x-api-key'];
      headers['content-length'] = String(rawBody.length);
      // Arena 网关自有工具：本地实现，不打到 windows-mcp 后端
      if (isToolCall && GATEWAY_TOOL_NAMES.has(toolName)) {
        try {
          const text = await this._callGatewayTool(toolName, toolArgs || {});
          this._audit({ tool: toolName, result: 'ok(gateway)', approved: approvedFlag });
          return this._sendSse(res, { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }] } });
        } catch (e) {
          this._audit({ tool: toolName, result: 'error(gateway): ' + String(e.message || e).slice(0, 160), approved: approvedFlag });
          return this._sendSse(res, { jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: 'ERROR: ' + String(e.message || e) }] } });
        }
      }
      // tools/list：转发后端并合并网关自有工具（合并失败则原样透传）
      if (body.method === 'tools/list') {
        const mergedBody = await this._windowsToolsMerged(rest, headers, rawBody);
        if (mergedBody) return this._sendSse(res, mergedBody);
      }
      // initialize：合并 resources 能力（合并失败则原样透传）
      if (body.method === 'initialize') {
        const mergedInit = await this._windowsInitMerged(rest, headers, rawBody);
        if (mergedInit) return this._sendSse(res, mergedInit);
      }
      // MCP resources：pelican / harvest 运行状态
      if (body.method === 'resources/list') {
        return this._sendSse(res, { jsonrpc: '2.0', id: body.id, result: { resources: this._mcpResources() } });
      }
      if (body.method === 'resources/read') {
        const uri = String((body.params && body.params.uri) || '');
        try {
          const r = await this._gwResourceRead(uri);
          if (!r) return this._sendSse(res, { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'unknown resource: ' + uri } });
          return this._sendSse(res, { jsonrpc: '2.0', id: body.id, result: r });
        } catch (e) {
          return this._sendSse(res, { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: String((e && e.message) || e) } });
        }
      }
      await new Promise(resolveUpstream => {
      const upstream = http.request({
        host: '127.0.0.1', port: backendPort, method: req.method, path: rest + u.search, headers,
      }, (up) => {
        if ((up.statusCode || 502) >= 400) controlFailed = true;
        up.once('error', error => { controlFailed = true; res.destroy(error); });
        up.once('aborted', () => { controlFailed = true; res.destroy(); });
        const outHeaders = { ...up.headers };
        delete outHeaders['transfer-encoding'];
        delete outHeaders.connection;
        res.writeHead(up.statusCode || 502, outHeaders);
        up.pipe(res);
        up.on('end', () => {
          if (isToolCall) { this._audit({ tool: toolName, result: 'http ' + up.statusCode, approved: approvedFlag }); }
        });
      });
      upstream.on('error', (err) => {
        controlFailed = true;
        if (isToolCall) this._audit({ tool: toolName, result: 'upstream error: ' + err.message, approved: approvedFlag });
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'upstream unavailable: ' + err.message }));
        } else { try { res.end(); } catch {} }
        resolveUpstream();
      });
      upstream.once('close', resolveUpstream);
      res.once('close', () => { if (!res.writableFinished) upstream.destroy(); });
      req.on('aborted', () => { try { upstream.destroy(); } catch {} });
      upstream.end(rawBody);
      });
    } catch (error) {
      controlFailed = true;
      try {
        if (error.code === 'USER_CONTROL' && requestId !== null && !res.headersSent) {
          return this._sendSse(res, { jsonrpc: '2.0', id: requestId, result: { isError: true, content: [{ type: 'text', text: error.message }] } });
        }
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(error.message || error) }));
      } catch {}
    } finally {
      if (finishControl && controlFailed) {
        try { await this.controlSession.release('tool-failed'); }
        catch (error) { this.log('control failure cleanup failed: ' + error.message); }
      }
      finishControl?.();
    }
  }
  _compLog(kind, event, detail) { this.log('[comp:' + kind + '] ' + event + (detail ? ' ' + detail : '')); }
  _compOk(kind) {
    const c = this._comp[kind]; if (!c) return;
    if (c.state !== 'ready') this._compLog(kind, 'ready', c.fails ? ('after ' + c.fails + ' failed attempt(s)') : '');
    c.state = 'ready'; c.error = ''; c.fails = 0; c.streak = 0; c.lastOk = Date.now();
  }
  _compFail(kind, err) {
    const c = this._comp[kind]; if (!c) return;
    c.state = 'failed'; c.error = String((err && err.message) || err || 'unknown');
    this._compLog(kind, 'failed', c.error);
  }
  _restartDelay(kind) {
    const fails = (this._comp[kind] && this._comp[kind].fails) || 0;
    return Math.min(60000, 2500 * Math.pow(2, Math.min(fails, 5))); // 2.5s 起翻倍，上限 60s
  }
  _portOpen(port, timeoutMs = 2500) {
    return new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port });
      const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
      s.setTimeout(timeoutMs);
      s.once('connect', () => done(true));
      s.once('timeout', () => done(false));
      s.once('error', () => done(false));
    });
  }
  _guardStart(kind, fn) {
    if (this._compStarting[kind]) return this._compStarting[kind];
    const p = (async () => { try { return await fn(); } finally { if (this._compStarting[kind] === p) delete this._compStarting[kind]; } })();
    this._compStarting[kind] = p;
    return p;
  }
  _startWatchdog() {
    if (this._watchdog) return;
    this._watchdog = setInterval(() => { this._watchdogTick().catch((e) => this.log('watchdog error: ' + String(e.message || e))); }, 15000);
    if (this._watchdog.unref) this._watchdog.unref();
    this._compLog('watchdog', 'started', 'interval=15s');
  }
  _stopWatchdog() {
    if (this._watchdog) { clearInterval(this._watchdog); this._watchdog = null; this._compLog('watchdog', 'stopped'); }
  }
  async _watchdogTick() {
    if (this._wdBusy || !this.wantRunning || this._stopping) return;
    this._wdBusy = true;
    try {
      // 网关（含浏览器桥）：进程内服务，探活失败两次才重启它自己
      if (this.gatewayReady) {
        if (await this._portOpen(this.settings.gatewayPort)) { this._comp.gateway.streak = 0; this.browserReady = true; }
        else if (++this._comp.gateway.streak >= 2) {
          this._compFail('gateway', new Error('health probe failed x2, restarting gateway only'));
          this.gatewayReady = false; this.browserReady = false;
          try { if (this.extSocket) this.extSocket.destroy(); } catch {}
          try { if (this.gateway) this.gateway.close(); } catch {}
          this.gateway = null;
          this._scheduleRestart('gateway');
        }
      } else if (!this._compStarting.gateway) this._scheduleRestart('gateway');
      // 电脑操作：活着但端口死了/启动超时 -> 只杀它并拉起
      const win = this.windows;
      if (win && win.exitCode === null) {
        if (this.windowsReady) {
          if (await this._portOpen(this.settings.windowsPort)) this._comp.windows.streak = 0;
          else if (++this._comp.windows.streak >= 2) {
            this._compFail('windows', new Error('port probe failed x2, restarting windows-mcp only'));
            this.windowsReady = false;
            await this._killChild('windows');
            this._scheduleRestart('windows');
          }
        } else if (this._windowsStartedAt && Date.now() - this._windowsStartedAt > 330000) {
          this._compFail('windows', new Error('start timeout >330s, restarting windows-mcp only'));
          await this._killChild('windows');
          this._scheduleRestart('windows');
        }
      } else if (this._windowsStandaloneEnabled() && !this._compStarting.windows) {
        // 独立常驻：不跟踪子进程，用端口探活；挂了由 supervisor 1.5s 复活，这里兜底重新 ensure
        if (await this._portOpen(this.settings.windowsPort, 800)) {
          this._comp.windows.streak = 0;
          if (!this.windowsReady) { this.windowsReady = true; this._compOk('windows'); }
        } else if (++this._comp.windows.streak >= 2) {
          if (this.windowsReady) this._compFail('windows', new Error('standalone windows-mcp probe failed x2, re-ensuring'));
          this.windowsReady = false;
          this._scheduleRestart('windows');
        }
      } else if (!this._compStarting.windows) this._scheduleRestart('windows');
      // 公网隧道按当前方式看护（切换中不插手，避免把旧/新隧道互相杀掉）
      if (this._switchState) { /* switching: watchdog stands by */ }
      else if (this.settings.tunnelMode === 'server') {
        if (this.relayConnected) { this._comp.server.streak = 0; this._compOk('server'); if (!this._committedUrl()) this.publicUrl = this.settings.serverUrl; }
        else if (!this._compStarting.server) this._scheduleRestart('server');
      }
      else if (this.settings.tunnelMode === 'tailscale') {
        const info = await this.probeTailscale(true);
        if (info.running) { this._comp.tailscale.streak = 0; this._compOk('tailscale'); if (!this._committedUrl()) this.publicUrl = 'https://' + info.dnsName + (info.port && info.port !== 443 ? ':' + info.port : ''); }
        else if (!this._compStarting.tailscale) this._scheduleRestart('tailscale');
      } else {
      // CF 隧道：活着但一直没地址 -> 只杀它并拉起；没进程 -> 拉起
      const cf = this.cloudflared;
      if (cf && cf.exitCode === null) {
        if (this._committedUrl()) this._comp.cloudflared.streak = 0;
        else if (this._cfStartedAt && Date.now() - this._cfStartedAt > 90000) {
          this._compFail('cloudflared', new Error('no tunnel url >90s, restarting cloudflared only'));
          await this._killChild('cloudflared');
          this._scheduleRestart('cloudflared');
        }
      } else if (!this._compStarting.cloudflared) this._scheduleRestart('cloudflared');
      }
      // 浏览器桥随网关；扩展没连只是等浏览器打开，不算故障、不重启
      this.browserReady = this.gatewayReady;
      this._comp.browser.state = this.extReady ? 'ready' : (this.gatewayReady ? 'waiting-ext' : 'failed');
      this._comp.browser.error = this.extReady ? '' : '等扩展连接（打开 Chrome/Edge）';
    } finally { this._wdBusy = false; }
  }
  async _killStale(kind) {
    // 只清 Arena 自己的旧进程：可执行路径必须在 runtimeDir 内（CF 精确到 bin\\cloudflared.exe），
    // 命令行还要带对应特征；其他程序一律不碰。保留当前跟踪的子进程。
    const keepPid = kind === 'cloudflared'
      ? (this.cloudflared && this.cloudflared.pid) || 0
      : (this.windows && this.windows.pid) || 0;
    const script = kind === 'cloudflared'
      ? "$exe=Join-Path $env:MCP_RUNTIME_DIR 'bin\\cloudflared.exe'; Get-CimInstance Win32_Process -Filter \"Name='cloudflared.exe'\" | Where-Object { $_.ProcessId -ne [int]$env:MCP_KEEP_PID -and $_.ExecutablePath -and $_.ExecutablePath.Equals($exe,[StringComparison]::OrdinalIgnoreCase) -and $_.CommandLine -and $_.CommandLine.Contains('tunnel') -and $_.CommandLine.Contains($env:MCP_GATEWAY_PORT) } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; Write-Output $_.ProcessId } catch {} }"
      : "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne [int]$env:MCP_KEEP_PID -and $_.Name -match '^(uv|python|pythonw|windows-mcp)' -and $_.CommandLine -and $_.CommandLine.Contains('windows-mcp') -and (($_.ExecutablePath -and $_.ExecutablePath.StartsWith($env:MCP_RUNTIME_DIR,[StringComparison]::OrdinalIgnoreCase)) -or $_.CommandLine.Contains($env:MCP_RUNTIME_DIR)) } | Sort-Object ProcessId -Descending | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; Write-Output $_.ProcessId } catch {} }";
    await new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 15000, env: { ...process.env, MCP_RUNTIME_DIR: this.runtimeDir, MCP_GATEWAY_PORT: String(this.settings.gatewayPort), MCP_KEEP_PID: String(keepPid) } }, (err, stdout) => {
        const pids = String(stdout || '').trim();
        if (pids) this._compLog(kind, 'killed stale orphan pid', pids.replace(/\s+/g, ','));
        if (err) this._compLog(kind, 'stale cleanup error', String(err.message || err));
        resolve();
      });
    });
    if (kind === 'windows') {
      // 等端口真正释放；还占着说明是别的程序，不误杀，如实报错
      for (let i = 0; i < 10; i++) {
        if (!(await this._portOpen(this.settings.windowsPort, 800))) return true;
        await sleep(500);
      }
      this._compLog('windows', 'port still occupied after orphan cleanup', String(this.settings.windowsPort));
      return false;
    }
    await sleep(400);
    return true;
  }
  _patchWindowsMcp() {
    let patched=0;
    try {
      const root=path.join(this.runtimeDir,'cache','archive-v0');
      const stack=[root];
      while(stack.length){ const dir=stack.pop(); let ents=[]; try{ents=fs.readdirSync(dir,{withFileTypes:true});}catch{continue;}
        for(const e of ents){ const p=path.join(dir,e.name); if(e.isDirectory()){stack.push(p);continue;}
          if(e.name!=='service.py'||!p.includes('windows_mcp')) continue;
          if (path.basename(path.dirname(p)) !== 'desktop') continue;
          const aiCursor=path.join(path.dirname(p),'ai_cursor.py');
          const aiSrc=path.join(__dirname,'ai-cursor.py');
          if(fs.existsSync(aiSrc)){const want=fs.readFileSync(aiSrc,'utf8'); if(!fs.existsSync(aiCursor)||fs.readFileSync(aiCursor,'utf8')!==want){fs.writeFileSync(aiCursor,want); patched++;}}
          // Fresh installations use the same visuals, retaining upstream ownership,
          // consent and health checks. Never delete upstream control modules.
          const adapter = fs.readFileSync(path.join(__dirname, 'windows-control-visual.py'), 'utf8');
          const adapterFile = path.join(path.dirname(p), 'arena_visual.py');
          if (!fs.existsSync(adapterFile) || fs.readFileSync(adapterFile, 'utf8') !== adapter) { fs.writeFileSync(adapterFile, adapter); patched++; }
          const entry = path.join(path.dirname(path.dirname(p)), '__main__.py');
          if (fs.existsSync(entry)) {
            const before = fs.readFileSync(entry, 'utf8');
            const after = before.replace('from windows_mcp.desktop import control_overlay', 'from windows_mcp.desktop import arena_visual as control_overlay');
            if (after !== before) { fs.writeFileSync(entry, after); patched++; }
          }
          let t=fs.readFileSync(p,'utf8'); const o=t;
          t=t.split('uia.Click(x, y)').join('uia.Click(x, y, waitTime=0.05)');
          t=t.split('uia.RightClick(x, y)').join('uia.RightClick(x, y, waitTime=0.05)');
          t=t.split('uia.MiddleClick(x, y)').join('uia.MiddleClick(x, y, waitTime=0.05)');
          t=t.replace('else 0.5)','else 0.05)');
          const di=t.indexOf('def drag'); if(di>=0){ const si=t.indexOf('sleep(0.5)',di); if(si>=0) t=t.slice(0,si)+'sleep(0)'+t.slice(si+10); }
          t=t.split('interval = 0.01 if effective_duration is None').join('interval = 0.002 if effective_duration is None');
          t=t.split('interval = 0.005 if effective_duration is None').join('interval = 0.002 if effective_duration is None');
          t=t.split('max(1, min(80, max(abs(x - cx), abs(y - cy)) // 20))').join('max(2, min(90, max(abs(x - cx), abs(y - cy)) // 12))');
          t=t.split('sleep(0.003)').join('sleep(0)');
          t=t.split('sleep(0.001)').join('sleep(0)');
          // Keep the real input cursor and its visual overlay together. A short
          // eased move is visible; sleep(0) made all intermediate points vanish.
          t=t.replace(/(    def move\(self, loc:[\s\S]*?)(?=\n    def )/, block=>block.replace(/sleep\(0\)/g,'sleep(0.007)'));
          t=t.split('uia.PressMouse(cx, cy, waitTime=0.05)').join('uia.PressMouse(cx, cy, waitTime=0.01)');
          t=t.split('uia.ReleaseMouse(waitTime=0.05)').join('uia.ReleaseMouse(waitTime=0.01)');
          t=t.split('cx + round((x - cx) * step / steps), cy + round((y - cy) * step / steps)').join('cx + round((x - cx) * (4 * (step / steps) ** 3 if step / steps < 0.5 else 1 - ((-2 * step / steps + 2) ** 3) / 2) + (-(y - cy)) * 0.07 * (1 if (cx + cy + x + y) % 2 else -1) * 4 * (step / steps) * (1 - step / steps)), cy + round((y - cy) * (4 * (step / steps) ** 3 if step / steps < 0.5 else 1 - ((-2 * step / steps + 2) ** 3) / 2) + (x - cx) * 0.07 * (1 if (cx + cy + x + y) % 2 else -1) * 4 * (step / steps) * (1 - step / steps))');
          t=t.split('uia.SetCursorPos(cx + (x - cx) * step // steps, cy + (y - cy) * step // steps)').join('uia.SetCursorPos(cx + round((x - cx) * (4 * (step / steps) ** 3 if step / steps < 0.5 else 1 - ((-2 * step / steps + 2) ** 3) / 2) + (-(y - cy)) * 0.07 * (1 if (cx + cy + x + y) % 2 else -1) * 4 * (step / steps) * (1 - step / steps)), cy + round((y - cy) * (4 * (step / steps) ** 3 if step / steps < 0.5 else 1 - ((-2 * step / steps + 2) ** 3) / 2) + (x - cx) * 0.07 * (1 if (cx + cy + x + y) % 2 else -1) * 4 * (step / steps) * (1 - step / steps)))');
          if(t!==o){fs.writeFileSync(p,t);patched++;} } }
      if(patched) this._compLog('windows','click/drag wait patched',String(patched));
    } catch(e){ this._compLog('windows','click patch failed',String(e.message||e)); }
    return patched;
  }
  // ---- Windows-MCP 独立常驻服务 ----
  // 由登录计划任务（或 detached 守护进程）拉起并看护 uv 里的 windows-mcp；App 启动只发现并复用，
  // App 退出不杀它；管理器的 health 探测/自动拉起仍作为 fallback。
  _windowsStandaloneEnabled() { return process.env.ARENA_WINDOWS_MCP_STANDALONE !== '0'; }
  _rootDir() { return path.dirname(path.dirname(this.runtimeDir)); }
  _windowsServiceConfigPath() { return path.join(this.dataDir, 'windows-mcp-service.json'); }
  _windowsServicePidFile() { return path.join(this.dataDir, 'windows-mcp-service.pid'); }
  _windowsServiceNode() {
    const cands = [process.env.ARENA_NODE_PATH, path.join(this._rootDir(), 'runtime', 'node.exe'), path.join('C:/Program Files/nodejs', 'node.exe')];
    for (const c of cands) { try { if (c && fs.existsSync(c)) return c; } catch {} }
    return '';
  }
  _windowsTaskName() {
    const h = crypto.createHash('sha256').update(String(this._rootDir()).toLowerCase()).digest('hex').slice(0, 8);
    return 'ArenaWorker-WindowsMCP-' + h;
  }
  _windowsServiceConfig() {
    const uv = path.join(this.runtimeDir, 'uv', 'uv.exe');
    const args = ['tool', 'run', 'windows-mcp', 'serve', '--transport', 'streamable-http', '--host', '127.0.0.1',
      '--port', String(this.settings.windowsPort), '--auth-key', this.internalToken, '--language', 'zh-CN', '--stateless-http', '--control', '--control-idle-timeout', '2'];
    const cfg = {
      version: 1, port: Number(this.settings.windowsPort), runtimeDir: this.runtimeDir, uv, args,
      logFile: this._logFile('windows-mcp.log'), pidFile: this._windowsServicePidFile(), taskName: this._windowsTaskName(),
    };
    cfg.sig = crypto.createHash('sha256').update(JSON.stringify({ port: cfg.port, runtimeDir: cfg.runtimeDir, uv, args })).digest('hex').slice(0, 16);
    return cfg;
  }
  _windowsServicePid() {
    try { const j = JSON.parse(fs.readFileSync(this._windowsServicePidFile(), 'utf8')); return j && Number(j.supervisor) ? j : null; } catch { return null; }
  }
  _pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
  }
  _killPidTree(pid) {
    return new Promise((resolve) => {
      try { execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()); setTimeout(resolve, 4000); } catch { resolve(); }
    });
  }
  async _discoverWindowsService() {
    if (!(await this._portOpen(this.settings.windowsPort, 600))) return false;
    try { await this._windowsControl(false); this._compLog('windows', 'discovered running windows-mcp, reusing it'); return true; }
    catch (e) { this._compLog('windows', 'port open but probe failed', String((e && e.message) || e)); return false; }
  }
  _windowsRunKeyName() { return 'ArenaWorkerWindowsMCP-' + crypto.createHash('sha256').update(String(this._rootDir()).toLowerCase()).digest('hex').slice(0, 8); }
  _windowsRunCommand(nodeExe) {
    // 用 powershell 隐藏启动 node（node.exe 是控制台程序，直接写 Run 会弹黑窗）
    const script = path.join(__dirname, 'windows-mcp-service.cjs');
    const cfgPath = this._windowsServiceConfigPath();
    return 'powershell.exe -NoProfile -WindowStyle Hidden -Command "Start-Process -WindowStyle Hidden -FilePath \'' + nodeExe + '\' -ArgumentList \'"' + script + '"\',\'"' + cfgPath + '"\'' + '"';
  }
  _installWindowsLogonFallback(nodeExe) {
    // 无管理员权限注册计划任务时，退回当前用户启动项（HKCU Run）：登录后隐藏启动 supervisor
    const name = this._windowsRunKeyName();
    const cmd = this._windowsRunCommand(nodeExe);
    const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    const ps = "$ErrorActionPreference='Stop'; New-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name " + q(name) + ' -Value ' + q(cmd) + ' -PropertyType String -Force | Out-Null';
    return new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 12000 }, (err) => err ? reject(new Error(String(err.message || err).slice(0, 300))) : resolve());
    });
  }
  _registerWindowsTask(cfg, nodeExe) {
    const script = path.join(__dirname, 'windows-mcp-service.cjs');
    const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    const arg = '"' + script + '" "' + this._windowsServiceConfigPath() + '"';
    const ps = [
      "$ErrorActionPreference='Stop'",
      '$a=New-ScheduledTaskAction -Execute ' + q(nodeExe) + ' -Argument ' + q(arg),
      '$t=New-ScheduledTaskTrigger -AtLogOn',
      '$s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -Hidden -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)',
      'Register-ScheduledTask -TaskName ' + q(cfg.taskName) + ' -Action $a -Trigger $t -Settings $s -Force | Out-Null',
    ].join('; ');
    return new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 25000 }, (err) => err ? reject(new Error(String(err.message || err).slice(0, 300))) : resolve());
    });
  }
  _startWindowsTask(name) {
    const q = "'" + String(name).replace(/'/g, "''") + "'";
    return new Promise((resolve, reject) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-ScheduledTask -TaskName ' + q], { windowsHide: true, timeout: 15000 }, (err) => err ? reject(new Error(String(err.message || err).slice(0, 300))) : resolve());
    });
  }
  _spawnWindowsSupervisor(cfgPath, nodeExe) {
    const script = path.join(__dirname, 'windows-mcp-service.cjs');
    const child = spawn(nodeExe, [script, cfgPath], { cwd: this.runtimeDir, env: { ...process.env }, detached: true, stdio: 'ignore', windowsHide: true });
    try { child.unref(); } catch {}
    this._compLog('windows', 'supervisor spawned detached', 'pid=' + child.pid);
    return child.pid;
  }
  async _ensureWindowsService() {
    const cfg = this._windowsServiceConfig();
    const cfgPath = this._windowsServiceConfigPath();
    const nodeExe = this._windowsServiceNode();
    if (!nodeExe) throw new Error('找不到 Node 运行时（runtime/node.exe），无法启动独立 windows-mcp 服务');
    if (!fs.existsSync(cfg.uv)) throw new Error('缺少 uv.exe：' + cfg.uv);
    let prev = null; try { prev = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch {}
    if (prev && prev.sig !== cfg.sig) {
      // 端口/key/路径变了：结束旧 supervisor 树（子进程一起），让它按新配置重新拉起
      const old = this._windowsServicePid();
      if (old && this._pidAlive(old.supervisor)) { this._compLog('windows', 'service config changed, stopping old supervisor', String(old.supervisor)); await this._killPidTree(old.supervisor); }
      try { fs.rmSync(this._windowsServicePidFile(), { force: true }); } catch {}
    }
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    const live = this._windowsServicePid();
    if (!(live && this._pidAlive(live.supervisor))) {
      let startedByTask = false, taskOk = false;
      try { await this._registerWindowsTask(cfg, nodeExe); taskOk = true; } catch (e) { this._compLog('windows', 'scheduled task register failed (will use detached supervisor)', String((e && e.message) || e).slice(0, 200)); }
      if (taskOk && await this._taskRegistered(cfg.taskName)) {
        try { await this._startWindowsTask(cfg.taskName); startedByTask = true; } catch (e) { this._compLog('windows', 'task start failed', String((e && e.message) || e).slice(0, 160)); }
        if (startedByTask) await sleep(1500);
      }
      if (!taskOk) {
        try { await this._installWindowsLogonFallback(nodeExe); this._compLog('windows', 'installed HKCU Run logon fallback'); }
        catch (e) { this._compLog('windows', 'logon fallback install failed', String((e && e.message) || e).slice(0, 200)); }
      }
      const after = this._windowsServicePid();
      if (!(startedByTask && after && this._pidAlive(after.supervisor))) this._spawnWindowsSupervisor(cfgPath, nodeExe);
    }
    const end = Date.now() + 300000;
    while (Date.now() < end) {
      if (this._stopping) throw new Error('已停止');
      if (await this._discoverWindowsService()) return true;
      await sleep(1000);
    }
    throw new Error('独立 windows-mcp 服务 300 秒内未就绪（见 ' + cfg.logFile + '）');
  }
  _taskRegistered(name) {
    const q = "'" + String(name).replace(/'/g, "''") + "'";
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'if (Get-ScheduledTask -TaskName ' + q + ' -ErrorAction SilentlyContinue) { "yes" }'], { windowsHide: true, timeout: 12000 }, (err, stdout) => resolve(!err && String(stdout || '').trim() === 'yes'));
    });
  }
  _keepWindowsOnStop(opts = {}) { return opts.stopWindowsService !== true && this._windowsStandaloneEnabled(); }
  async startWindowsMcp() {
    if (this.windows && this.windows.exitCode === null) {
      try {
        await this._waitPort(this.settings.windowsPort, 10000, this.windows);
        this.windowsReady = true; this._compOk('windows'); return;
      } catch (e) {
        this._compLog('windows', 'existing child unhealthy, killing it', String(e.message || e));
        await this._killChild('windows');
      }
    }
    // 先发现并复用已经在跑的 windows-mcp（独立常驻服务，或上次 App 留下的）
    if (await this._discoverWindowsService()) { this.windowsReady = true; this._compOk('windows'); return; }
    if (this._windowsStandaloneEnabled()) {
      try {
        await this._ensureWindowsService();
        this.windowsReady = true; this._compOk('windows');
        this._compLog('windows', 'standalone service ready');
        return;
      } catch (e) {
        this._compLog('windows', 'standalone service unavailable, fallback to direct spawn', String((e && e.message) || e).slice(0, 200));
      }
    }
    const uv = path.join(this.runtimeDir, 'uv', 'uv.exe');
    if (!fs.existsSync(uv)) { const e = new Error('缺少 uv.exe：' + uv); this._compFail('windows', e); throw e; }
    const portFree = await this._killStale('windows');
    if (!portFree) { const e = new Error('电脑操作端口 ' + this.settings.windowsPort + ' 被其他程序占用（不是 Arena 的进程，未误杀）'); this._compFail('windows', e); throw e; }
    this._patchWindowsMcp(); const out = this._openLog(this._logFile('windows-mcp.log'));
    const args = ['tool', 'run', 'windows-mcp', 'serve', '--transport', 'streamable-http', '--host', '127.0.0.1',
      '--port', String(this.settings.windowsPort), '--auth-key', this.internalToken, '--language', 'zh-CN', '--stateless-http', '--control', '--control-idle-timeout', '2'];
    const child = spawn(uv, args, { cwd: this.runtimeDir, env: this._uvEnv(), windowsHide: true, stdio: ['ignore', out, out] });
    this.windows = child;
    this._windowsStartedAt = Date.now();
    this._comp.windows.state = 'starting';
    this._compLog('windows', 'starting', 'pid=' + child.pid);
    child.on('exit', (code) => {
      if (this.windows === child) {
        this.windowsReady = false; this.windows = null;
        if (this.controlSession.owner === 'desktop') this.controlSession.release('desktop-service-exited', true).catch(error => this.log('pointer recovery failed: ' + error.message));
        this._compFail('windows', new Error('windows-mcp exited ' + code));
        if (this.wantRunning && !this._stopping) this._scheduleRestart('windows');
      }
    });
    child.on('error', (err) => { this.lastError = 'windows-mcp: ' + err.message; this._compFail('windows', err); });
    try {
      await this._waitPort(this.settings.windowsPort, 300000, child);
    } catch (e) {
      this._compFail('windows', e);
      if (this.windows === child) await this._killChild('windows');
      if (this.wantRunning && !this._stopping) this._scheduleRestart('windows');
      throw e;
    }
    this.windowsReady = true;
    // On a fresh install uv resolves the package only after its first launch.
    // Restart once if that resolution just introduced files needing the adapter.
    if (this._patchWindowsMcp() > 0) {
      await this._killChild('windows');
      return this.startWindowsMcp();
    }
    this._compOk('windows');
  }
  async startCloudflared(opts = {}) {
    const gen = opts.gen != null ? opts.gen : this._tunnelGen;
    const named = !!String(this.settings.cfTunnelName||'').trim();
    if (this.cloudflared && this.cloudflared.exitCode === null && this._committedUrl() && this.settings.tunnelMode==='cf' && !opts.forceNew) { this._compOk('cloudflared'); return this.publicUrl; }
    if (this.cloudflared && this.cloudflared.exitCode === null && this._cfUrl && this._urlMatchesMode('cf',this._cfUrl) && !opts.forceNew) { this._compOk('cloudflared'); return this._cfUrl; }
    if (named && !String(this.settings.cfPublicUrl||'').trim()) { const e = new Error('命名隧道需要同时填写公网域名：点 Cloudflare「使用方法」填写'); this._compFail('cloudflared', e); throw e; }
    // 快速隧道被 Cloudflare 按 IP 限流（429）才进入冷却；命名隧道走账号凭据，不受限流影响
    if (!named && Date.now() < (this._cfRateLimitedUntil || 0)) { const mins = Math.max(1, Math.ceil((this._cfRateLimitedUntil - Date.now()) / 60000)); const e = new Error('Cloudflare 临时隧道限流（HTTP 429），冷却中约 ' + mins + ' 分钟，不反复重试；请用 Tailscale/直达服务器，或按 Cloudflare「使用方法」配置命名隧道'); this._compFail('cloudflared', e); throw e; }
    if (opts.forceNew && this.cloudflared && this.cloudflared.exitCode === null) { await this._killChild('cloudflared'); this._cfUrl = ''; }
    await this._killStale('cloudflared');
    // Let cloudflared resolve named tunnels and UUID credentials in its standard config directory.
    return new Promise((resolve, reject) => {
      const exe = path.join(this.runtimeDir, 'bin', 'cloudflared.exe');
      if (!fs.existsSync(exe)) { const e = new Error('缺少 cloudflared.exe：' + exe); this._compFail('cloudflared', e); reject(e); return; }
      if (this.cloudflared && this.cloudflared.exitCode === null && this._cfUrl && !opts.forceNew) { resolve(this._cfUrl); return; }
      this.cloudflaredLog = '';
      const gateway = 'http://127.0.0.1:' + this.settings.gatewayPort;
      const args = named
        ? ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', gateway, 'run', String(this.settings.cfTunnelName).trim()]
        : ['tunnel', '--url', gateway, '--no-autoupdate', '--protocol', 'http2'];
      const child = spawn(exe, args, { cwd: this.runtimeDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.cloudflared = child;
      this._cfStartedAt = Date.now();
      this._comp.cloudflared.state = 'starting';
      this._compLog('cloudflared', 'starting', 'pid=' + child.pid + (named ? ' (named ' + this.settings.cfTunnelName + ')' : ''));
      let resolved = false;
      const timer = setTimeout(() => {
        if (resolved) return;
        resolved = true; try { child.kill(); } catch {}
        const e = new Error('Cloudflare 隧道 60 秒内未返回地址：' + (this.cloudflaredLog.slice(-220) || '无输出'));
        this._compFail('cloudflared', e);
        reject(e);
      }, 60000);
      const onData = (chunk) => {
        const text = String(chunk || '').replace(/\x1b\[[0-9;]*m/g, '');
        this.cloudflaredLog = (this.cloudflaredLog + text).slice(-8000);
        try { fs.appendFileSync(this._logFile('cloudflared.log'), text); } catch {}
        const mm = this.cloudflaredLog.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (mm && this.cloudflared === child) this._cfUrl = mm[0];
        // 地址出现不算通：等 Registered tunnel connection 才算隧道真建立
        if (this._cfUrl && /Registered tunnel connection/.test(this.cloudflaredLog) && this.cloudflared === child) {
          this._cfRateLimitedUntil = 0; this._saveCfCooldown();
          if (this.settings.tunnelMode === 'cf' && !this._switchState && gen === this._tunnelGen) this.publicUrl = this._cfUrl;
          this._compOk('cloudflared');
          if (!resolved) { resolved = true; clearTimeout(timer); resolve(this._cfUrl); }
        }
        // 命名隧道：cloudflared 不打印公网地址，用配置的域名作为已注册地址
        if (named && !this._cfUrl && /Registered tunnel connection/.test(this.cloudflaredLog) && this.cloudflared === child) {
          this._cfUrl = String(this.settings.cfPublicUrl).replace(/\/+$/, '');
          if (this.settings.tunnelMode === 'cf' && !this._switchState && gen === this._tunnelGen) this.publicUrl = this._cfUrl;
          this._compOk('cloudflared');
          if (!resolved) { resolved = true; clearTimeout(timer); resolve(this._cfUrl); }
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (err) => { this._compFail('cloudflared', err); if (!resolved) { resolved = true; clearTimeout(timer); reject(err); } });
      child.on('exit', (code) => {
        const rateLimited = /quick tunnel provisioning failed with status 429|status 429/i.test(this.cloudflaredLog || '');
        if (rateLimited) { this._cfRateLimitedUntil = Date.now() + 30 * 60 * 1000; this._saveCfCooldown(); }
        const exitMsg = rateLimited ? 'Cloudflare 临时隧道限流（HTTP 429），已进入 30 分钟冷却（落盘，重启不重试），不反复重试' : 'cloudflared 退出（code ' + code + '）';
        if (this.cloudflared === child) {
          this.cloudflared = null;
          const deadUrl = this._cfUrl; this._cfUrl = '';
          if (this.publicUrl === deadUrl) this.publicUrl = '';
          this._compFail('cloudflared', new Error(exitMsg));
          if (!rateLimited && this.wantRunning && !this._stopping && !this._switchState && this.settings.tunnelMode === 'cf') this._scheduleRestart('cloudflared');
        }
        if (!resolved) { resolved = true; clearTimeout(timer); reject(new Error(exitMsg)); }
      });
    });
  }

  _tailscaleExe() {
    const cands = [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe')];
    for (const c of cands) if (fs.existsSync(c)) return c;
    return '';
  }
  _runTs(args, timeout = 30000) {
    const exe = this._tailscaleExe();
    if (!exe) return Promise.reject(new Error('未安装 Tailscale'));
    return new Promise((resolve, reject) => {
      execFile(exe, args, { windowsHide: true, timeout }, (err, stdout, stderr) => {
        const out = String(stdout || ''), er = String(stderr || '');
        if (err) { const e = new Error((er || out || err.message).trim().slice(0, 400)); e.stdout = out; e.stderr = er; reject(e); }
        else resolve({ stdout: out, stderr: er });
      });
    });
  }
  async probeTailscale(force = false) {
    if (!force && Date.now() - this.tsInfo.checkedAt < 10000) return this.tsInfo;
    if (this._tsProbing) return this._tsProbing;
    this._tsProbing = (async () => {
      const info = { installed: !!this._tailscaleExe(), loggedIn: false, dnsName: '', port: 0, running: false, error: '', checkedAt: Date.now() };
      if (!info.installed) { info.error = '未安装 Tailscale'; this.tsInfo = info; return info; }
      try {
        const st = JSON.parse((await this._runTs(['status', '--json'], 15000)).stdout);
        info.loggedIn = st.BackendState === 'Running';
        info.dnsName = String((st.Self && st.Self.DNSName) || '').replace(/\.$/, '');
        if (!info.loggedIn) info.error = 'Tailscale 未登录（状态 ' + (st.BackendState || '未知') + '）';
        else {
          const serve = JSON.parse((await this._runTs(['serve', 'status', '--json'], 15000)).stdout || '{}');
          const web = serve.Web || {}, allow = serve.AllowFunnel || {};
          for (const [hostPort, cfg] of Object.entries(web)) {
            const handlers = (cfg && cfg.Handlers) || {};
            for (const h of Object.values(handlers)) {
              if (h && String(h.Proxy || '') === 'http://127.0.0.1:' + this.settings.gatewayPort && allow[hostPort]) {
                info.port = Number(hostPort.split(':').pop()) || 443;
                info.running = true;
              }
            }
          }
        }
      } catch (e) { info.error = String(e.message || e).slice(0, 300); }
      this.tsInfo = info;
      return info;
    })();
    try { return await this._tsProbing; } finally { this._tsProbing = null; }
  }
  async startTailscale(opts = {}) {
    const commit = !opts.noCommit;
    const info = await this.probeTailscale(true);
    if (!info.installed) { const e = new Error('未安装 Tailscale：点 Tailscale 行「使用方法」下载安装'); this._compFail('tailscale', e); throw e; }
    if (!info.loggedIn) { const e = new Error(info.error || 'Tailscale 未登录：先打开 Tailscale 登录'); this._compFail('tailscale', e); throw e; }
    if (info.running) {
      const url = 'https://' + info.dnsName + (info.port !== 443 ? ':' + info.port : '');
      if (commit && this.settings.tunnelMode === 'tailscale' && !this._switchState) this.publicUrl = url;
      this._compOk('tailscale'); this._compLog('tailscale', 'already funnel', url);
      return url;
    }
    // 选空闲 Funnel 端口，绝不覆盖已有配置（如 MuseLink 的 443）
    let used = new Set();
    try {
      const serve = JSON.parse((await this._runTs(['serve', 'status', '--json'], 15000)).stdout || '{}');
      for (const k of Object.keys(serve.Web || {})) used.add(Number(k.split(':').pop()));
      for (const k of Object.keys(serve.TCP || {})) used.add(Number(k));
    } catch {}
    const port = [8443, 10000].find(x => !used.has(x));
    if (!port) { const e = new Error('Tailscale Funnel 端口 8443/10000 都被占用，未覆盖现有配置'); this._compFail('tailscale', e); throw e; }
    this._comp.tailscale.state = 'starting';
    this._compLog('tailscale', 'starting funnel', 'https=' + port + ' -> 127.0.0.1:' + this.settings.gatewayPort);
    try {
      await this._runTs(['funnel', '--bg', '--yes', '--https=' + port, 'http://127.0.0.1:' + this.settings.gatewayPort], 60000);
    } catch (e) {
      const msg = String(e.message || e);
      const hint = /funnel/i.test(msg) && /(not enabled|enable|permission|denied)/i.test(msg)
        ? 'Tailscale Funnel 未开启：按「使用方法」在管理后台开启 Funnel 后重试。' + msg : msg;
      const er = new Error(hint.slice(0, 400)); this._compFail('tailscale', er); throw er;
    }
    const after = await this.probeTailscale(true);
    if (!after.running) { const e = new Error('Funnel 已执行但未确认生效：' + (after.error || 'serve 状态无 Arena 入口')); this._compFail('tailscale', e); throw e; }
    const url = 'https://' + after.dnsName + (after.port !== 443 ? ':' + after.port : '');
    if (commit && this.settings.tunnelMode === 'tailscale' && !this._switchState) this.publicUrl = url;
    this._compOk('tailscale'); this._compLog('tailscale', 'funnel ready', url);
    return url;
  }
  async stopTailscale() {
    // 只关 Arena 网关对应的 Funnel 入口，不碰 MuseLink 等其他配置
    const info = await this.probeTailscale(true).catch(() => this.tsInfo);
    if (info && info.running && info.port) {
      try { await this._runTs(['funnel', '--https=' + info.port, 'off'], 30000); this._compLog('tailscale', 'funnel off', 'https=' + info.port); }
      catch (e) { this._compLog('tailscale', 'funnel off error', String(e.message || e)); }
      await this.probeTailscale(true).catch(() => {});
    }
    if (this._urlMatchesMode('tailscale', this.publicUrl)) this.publicUrl = '';
    this._comp.tailscale.state = 'stopped';
  }

  saveServerConfig(patch = {}) {
    const url = String(patch.url || '').trim().replace(/\/+$/, '');
    if (url && !/^https:\/\/[^\s/]+$/i.test(url)) throw new Error('直达服务器地址必须是 https://域名 形式');
    if (url) this.saveSettings({ serverUrl: url });
    const key = String(patch.key || '').trim();
    if (key) {
      this.serverKey = key;
      const tmp = this.serverFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ key }), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.serverFile);
      try { execFile('icacls', [this.serverFile, '/inheritance:r', '/grant:r', (process.env.USERNAME || '') + ':F'], () => {}); } catch {}
    }
    return { url: this.settings.serverUrl, hasKey: !!this.serverKey };
  }
  _relaySend(obj) {
    if (!this.relay || this.relay.destroyed) return false;
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    const mask = crypto.randomBytes(4);
    let header;
    if (payload.length < 126) { header = Buffer.alloc(2); header[1] = 0x80 | payload.length; }
    else if (payload.length < 65536) { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(payload.length, 2); }
    else { header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2); }
    header[0] = 0x81;
    const masked = Buffer.alloc(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
    try { this.relay.write(Buffer.concat([header, mask, masked])); return true; } catch { return false; }
  }
  _relayForward(msg) {
    const body = Buffer.from(msg.body_b64 || '', 'base64');
    const headers = { ...(msg.headers || {}) };
    headers.host = '127.0.0.1:' + this.settings.gatewayPort;
    headers['content-length'] = String(body.length);
    const up = http.request({ host: '127.0.0.1', port: this.settings.gatewayPort, method: msg.method || 'GET', path: msg.path || '/', headers }, (res) => {
      let first = true;
      res.on('data', (chunk) => {
        this._relaySend({ type: 'res', id: msg.id, status: first ? res.statusCode : undefined, headers: first ? res.headers : undefined, chunk_b64: chunk.toString('base64'), final: false });
        first = false;
      });
      res.on('end', () => this._relaySend({ type: 'res', id: msg.id, status: first ? res.statusCode : undefined, headers: first ? res.headers : undefined, chunk_b64: '', final: true }));
    });
    up.on('error', (e) => this._relaySend({ type: 'res', id: msg.id, status: 502, headers: { 'content-type': 'application/json' }, chunk_b64: Buffer.from(JSON.stringify({ ok: false, error: 'gateway unavailable: ' + e.message })).toString('base64'), final: true }));
    up.end(body);
  }
  async startServerRelay(opts = {}) {
    const url = String(this.settings.serverUrl || '').replace(/\/+$/, '');
    if (!url) { const e = new Error('未填直达服务器地址：点直达服务器「使用方法」填写'); this._compFail('server', e); throw e; }
    if (!this.serverKey) { const e = new Error('未填直达服务器密钥：点直达服务器「使用方法」填写'); this._compFail('server', e); throw e; }
    if (this.relayConnected && this.relay && !this.relay.destroyed) { this._compOk('server'); return url; }
    this._comp.server.state = 'starting';
    const u = new URL(url + '/relay/connect');
    const lib = u.protocol === 'https:' ? https : http;
    await new Promise((resolve, reject) => {
      let done = false; const fin = (e) => { if (!done) { done = true; e ? reject(e) : resolve(); } };
      const key = crypto.randomBytes(16).toString('base64');
      const req = lib.request({ host: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname, method: 'GET',
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key, 'X-Relay-Key': this.serverKey } });
      req.setTimeout(20000, () => { req.destroy(); fin(new Error('直达服务器连接超时')); });
      req.on('upgrade', (res, socket) => {
        this.relay = socket; this.relayConnected = true;
        socket.setNoDelay(true);
        let buf = Buffer.alloc(0); let frag = [];
        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 2) {
            const finBit = buf[0] & 0x80; const op = buf[0] & 0x0f; let ln = buf[1] & 0x7f; let off = 2;
            if (ln === 126) { if (buf.length < 4) return; ln = buf.readUInt16BE(2); off = 4; }
            else if (ln === 127) { if (buf.length < 10) return; ln = Number(buf.readBigUInt64BE(2)); off = 10; }
            if (buf.length < off + ln) return;
            const payload = buf.slice(off, off + ln); buf = buf.slice(off + ln);
            if (op === 9) { // ping -> pong (masked client frame)
              const mask = crypto.randomBytes(4); const m = Buffer.alloc(payload.length);
              for (let i = 0; i < payload.length; i++) m[i] = payload[i] ^ mask[i % 4];
              try { socket.write(Buffer.concat([Buffer.from([0x8a, 0x80 | payload.length]), mask, m])); } catch {}
              continue;
            }
            if (op === 8) { try { socket.destroy(); } catch {} return; }
            frag.push(payload);
            if (finBit) {
              const text = Buffer.concat(frag).toString('utf8'); frag = [];
              try { const msg = JSON.parse(text); if (msg.type === 'req') this._relayForward(msg); } catch {}
            }
          }
        });
        const onClose = () => {
          if (this.relay === socket) { this.relay = null; this.relayConnected = false; }
          this._comp.server.state = 'stopped';
          if (this.wantRunning && !this._stopping && !this._switchState && this.settings.tunnelMode === 'server') this._scheduleRestart('server');
        };
        socket.on('close', onClose); socket.on('error', onClose);
        this._compOk('server'); this._compLog('server', 'relay connected', url);
        fin();
      });
      req.on('response', (res) => { let b = ''; res.on('data', c => b += c); res.on('end', () => fin(new Error('直达服务器拒绝连接（HTTP ' + res.statusCode + '）' + (b ? '：' + b.slice(0, 120) : '')))); });
      req.on('error', (e) => fin(new Error('直达服务器连接失败：' + e.message)));
      req.end();
    }).catch((e) => { this._compFail('server', e); throw e; });
    if (!opts.noCommit && this.settings.tunnelMode === 'server' && !this._switchState) this.publicUrl = url;
    return url;
  }
  async stopServerRelay() {
    const s = this.relay; this.relay = null; this.relayConnected = false;
    if (s) { try { s.destroy(); } catch {} }
    if (this.settings.tunnelMode === 'server') this.publicUrl = '';
    this._comp.server.state = 'stopped';
  }
  async setTunnelMode(mode) {
    mode = ['tailscale','server'].includes(mode) ? mode : 'cf';
    // 连点同一方式只执行一次：重复排队会反复建隧道（CF quick tunnel 就是这样被 429 的）
    if (this._switchQueued && this._switchQueued.mode === mode) return this._switchQueued.promise;
    const run = () => this._setTunnelMode(mode);
    const p = this._switchQueue.then(run, run);
    this._switchQueue = p.catch(() => {});
    this._switchQueued = { mode, promise: p };
    p.catch(()=>{}).finally(()=>{ if (this._switchQueued && this._switchQueued.promise === p) this._switchQueued = null; });
    return p;
  }
  _clearTunnelRestartTimers() {
    if (!this._restartTimers) return;
    for (const k of ['cloudflared', 'tailscale', 'server']) {
      if (this._restartTimers[k]) { clearTimeout(this._restartTimers[k]); this._restartTimers[k] = null; }
    }
  }
  async _stopTunnelKind(kind) {
    if (kind === 'tailscale') await this.stopTailscale();
    else if (kind === 'server') await this.stopServerRelay();
    else { await this._killChild('cloudflared'); await this._killStale('cloudflared'); this._cfUrl = ''; }
  }
  async _tryFallbackTunnel(excludeModes, reason) {
    // 当前隧道已死/目标失败时自动落可用项：Tailscale -> 直达服务器 -> Cloudflare，逐个启动+外部验证，成功才提交
    const label = tunnelLabel;
    const errors = [];
    for (const cand of ['tailscale', 'server', 'cf']) {
      if ((excludeModes || []).includes(cand)) continue;
      if (cand === 'server' && !(this.settings.serverUrl && this.serverKey)) { errors.push('直达服务器未配置地址/密钥'); continue; }
      if (cand === 'cf' && Date.now() < (this._cfRateLimitedUntil || 0)) { errors.push('Cloudflare 限流冷却中（HTTP 429）'); continue; }
      try {
        this._compLog('tunnel', 'fallback try', cand + ' (reason: ' + String(reason || '').slice(0, 160) + ')');
        let url = '';
        if (cand === 'tailscale') url = await this._guardStart('tailscale', () => this.startTailscale({ noCommit: true }));
        else if (cand === 'server') url = await this._guardStart('server', () => this.startServerRelay({ noCommit: true }));
        else url = await this._guardStart('cloudflared', () => this.startCloudflared({ forceNew: false }));
        if (!this._urlMatchesMode(cand, url)) throw new Error('地址与方式不匹配：' + (url || '空'));
        const healthy = await this._verifyPublicHealth(url, cand === 'cf' ? 15000 : 25000, cand);
        if (!healthy) throw new Error(label(cand) + ' 地址外部 health 验证未通过：' + url);
        this.saveSettings({ tunnelMode: cand });
        this.publicUrl = url;
        this._compLog('tunnel', 'fallback committed', cand + ' ' + url);
        for (const other of ['cf', 'tailscale', 'server']) {
          if (other === cand) continue;
          if (other === 'cf' && this.cloudflared && this.cloudflared.exitCode === null && this._cfUrl) { this._compLog('tunnel', 'cf kept warm', this._cfUrl); continue; } // CF 保温复用，切回不重新 provisioning，避免 429
          try { await this._stopTunnelKind(other); } catch (e) { this._compLog('tunnel', 'fallback stop other failed', other + ': ' + String(e.message || e)); }
        }
        this.publicUrl = url; // 停旧隧道不许动已提交地址
        return { mode: cand, url, errors };
      } catch (e) {
        const m = String((e && e.message) || e);
        errors.push(label(cand) + '：' + m);
        this._compLog('tunnel', 'fallback failed', cand + ': ' + m);
        try { await this._stopTunnelKind(cand); } catch {}
      }
    }
    return { mode: '', url: '', errors };
  }
  async _setTunnelMode(mode) {
    const prev = this.settings.tunnelMode;
    const prevUrl = this._committedUrl();
    const label = tunnelLabel;
    if (prev === mode && prevUrl && !this._switchState) return this.status();
    if (prev === mode && this.wantRunning && !this._stopping && !prevUrl) {
      // 同方式但地址丢了：按当前方式重新拉起并验证，方式不变
    } else if (prev === mode && !this.wantRunning) {
      return this.status();
    }
    const gen = ++this._tunnelGen;
    this._switchState = { from: prev, to: mode, startedAt: Date.now() };
    this._switchError = '';
    this._clearTunnelRestartTimers();
    this._compLog('tunnel', 'atomic switch start', prev + '(' + (prevUrl || 'no-url') + ') -> ' + mode);
    try {
      if (!this.wantRunning || this._stopping) {
        // 未启动公网：只改选择并清地址，不留旧隧道冒充新方式
        await this._stopTunnelKind(prev === mode ? mode : prev).catch(() => {});
        if (prev !== mode) await this._stopTunnelKind(mode).catch(() => {});
        this.publicUrl = '';
        this.saveSettings({ tunnelMode: mode });
        this._compLog('tunnel', 'atomic switch committed (stopped)', mode);
        return this.status();
      }
      // 1) 先把新隧道拉起并外部验证，旧隧道保持不动（可回滚）
      let newUrl = '';
      if (mode === 'tailscale') newUrl = await this._guardStart('tailscale', () => this.startTailscale({ noCommit: true }));
      else if (mode === 'server') newUrl = await this._guardStart('server', () => this.startServerRelay({ noCommit: true }));
      else newUrl = await this._guardStart('cloudflared', () => this.startCloudflared({ gen, forceNew: false })); // 保温复用已有 quick tunnel，绝不为切换重建
      if (!this._urlMatchesMode(mode, newUrl)) throw new Error('新隧道返回地址与方式不匹配：' + (newUrl || '空'));
      const healthy = await this._verifyPublicHealth(newUrl, mode === 'cf' ? 15000 : 25000, mode);
      if (!healthy) throw new Error(label(mode) + ' 地址外部 health 验证未通过：' + newUrl);
      if (gen !== this._tunnelGen) throw new Error('切换已被更新的操作取代');
      // 2) 验证成功才一次性提交：方式 + 地址同时生效
      this.saveSettings({ tunnelMode: mode });
      this.publicUrl = newUrl;
      this._switchState = null;
      this._compLog('tunnel', 'atomic switch committed', mode + ' ' + newUrl);
      // 3) 提交后再停旧隧道（停失败只记日志，不影响已提交的一致状态）
      if (prev !== mode && prev === 'cf' && this.cloudflared && this.cloudflared.exitCode === null && this._cfUrl) {
        this._compLog('tunnel', 'cf kept warm', this._cfUrl); // 切走不杀 CF，切回直接复用同一地址，不触发 provisioning 限流
      } else if (prev !== mode) {
        try { await this._stopTunnelKind(prev); }
        catch (e) { this._compLog('tunnel', 'stop old tunnel after commit failed', String(e.message || e)); }
        // 停旧隧道不许动已提交地址
        this.publicUrl = newUrl;
      }
      return this.status();
    } catch (e) {
      // 回滚：原隧道还活着就恢复原样；原隧道已死无可用地址则自动落可用项，不保持死隧道
      let msg = String((e && e.message) || e);
      const prevAlive = !!prevUrl && (prev === 'cf' ? !!(this.cloudflared && this.cloudflared.exitCode === null) : prev === 'server' ? !!this.relayConnected : !!this.tsInfo.running);
      if (this.wantRunning && !this._stopping && !prevAlive) {
        if (prev !== mode) { try { await this._stopTunnelKind(mode); } catch {} }
        const fb = await this._tryFallbackTunnel([prev, mode], msg);
        this._switchState = null;
        if (fb.mode) {
          this._switchError = '切换到 ' + label(mode) + ' 失败（' + msg + '），原方式已不可用，已自动落到 ' + label(fb.mode) + '（' + fb.url + '）';
          this.lastError = this._switchError;
          this._compLog('tunnel', 'atomic switch fallback', this._switchError);
          throw new Error(this._switchError);
        }
        if (fb.errors.length) msg += '；自动回退也失败：' + fb.errors.join(' | ');
      } else {
        this._switchState = null;
        if (prev !== mode && mode !== 'cf') {
          try { await this._stopTunnelKind(mode); } catch {}
        }
      }
      this.saveSettings({ tunnelMode: prev });
      this.publicUrl = prevAlive ? prevUrl : '';
      this._switchError = '切换到 ' + label(mode) + ' 失败，已保持 ' + label(prev) + (prevAlive && prevUrl ? '（' + prevUrl + '）' : '（当前无可用公网地址）') + '：' + msg;
      this.lastError = this._switchError;
      this._compLog('tunnel', 'atomic switch rolled back', this._switchError);
      throw new Error(this._switchError);
    } finally {
      if (this._switchState && this._switchState.to === mode) this._switchState = null;
    }
  }
  _scheduleRestart(kind) {
    if (!this.wantRunning || this._stopping) return;
    if (kind === 'cloudflared' && Date.now() < (this._cfRateLimitedUntil || 0)) return; // 429 冷却期不排重试
    if (this._switchState && ['cloudflared','tailscale','server'].includes(kind)) return;
    this._restartTimers = this._restartTimers || {};
    if (this._restartTimers[kind]) return;
    const delay = this._restartDelay(kind);
    if (this._comp[kind]) this._comp[kind].fails++;
    this._compLog(kind, 'restart scheduled', 'in ' + Math.round(delay / 1000) + 's (attempt ' + ((this._comp[kind] && this._comp[kind].fails) || 1) + ')');
    this._restartTimers[kind] = setTimeout(async () => {
      this._restartTimers[kind] = null;
      if (!this.wantRunning || this._stopping) return;
      try {
        if (kind === 'cloudflared') { if (this.settings.tunnelMode !== 'cf') return; await this._guardStart(kind, () => this.startCloudflared()); }
        else if (kind === 'tailscale') { if (this.settings.tunnelMode !== 'tailscale') return; await this._guardStart(kind, () => this.startTailscale()); }
        else if (kind === 'server') { if (this.settings.tunnelMode !== 'server') return; await this._guardStart(kind, () => this.startServerRelay()); }
        else if (kind === 'windows') await this._guardStart(kind, () => this.startWindowsMcp());
        else if (kind === 'gateway') await this._guardStart(kind, () => this.startGateway());
      } catch (error) {
        this._compFail(kind, error);
        if (this.wantRunning && !this._stopping) this._scheduleRestart(kind);
      }
    }, delay);
  }
  async startAll() {
    const label0 = tunnelLabel;
    if (this._starting) return this._starting;
    if (this._switchState) return this.status(); // 切换中不打断、不清状态
    this._tunnelGen++; this._switchError = '';
    this.wantRunning = true;
    this._stopping = false;
    this.lastError = '';
    for (const k of Object.keys(this._comp)) { this._comp[k].fails = 0; this._comp[k].streak = 0; }
    this._startWatchdog();
    this._starting = (async () => {
      // 四组件并行独立启动：网关/电脑操作/CF 互不挡路，浏览器桥随网关
      const jobs = [
        ['gateway', () => this.startGateway()],
        ['windows', () => this.startWindowsMcp()],
        this.settings.tunnelMode === 'tailscale' ? ['tailscale', () => this.startTailscale()] : this.settings.tunnelMode === 'server' ? ['server', () => this.startServerRelay()] : ['cloudflared', () => this.startCloudflared()],
      ];
      const results = await Promise.allSettled(jobs.map(([k, fn]) => this._guardStart(k, fn)));
      this.browserReady = this.gatewayReady;
      const errs = [];
      results.forEach((r, i) => {
        if (r.status === 'rejected') {
          const kind = jobs[i][0];
          this._compFail(kind, r.reason);
          errs.push(kind + ': ' + String((r.reason && r.reason.message) || r.reason));
          if (this.wantRunning && !this._stopping) this._scheduleRestart(kind); // 失败自愈，不等下次打开
        }
      });
      // 打开时选中隧道起不来（如 CF 429）：自动落可用项，不停在死隧道
      if (results[2] && results[2].status === 'rejected' && this.wantRunning && !this._stopping) {
        const prevMode = this.settings.tunnelMode;
        this._switchState = { from: prevMode, to: 'fallback', startedAt: Date.now() };
        try {
          const fb = await this._tryFallbackTunnel([prevMode], String((results[2].reason && results[2].reason.message) || results[2].reason));
          if (fb.mode) {
            this._clearTunnelRestartTimers();
            for (let i = errs.length - 1; i >= 0; i--) if (errs[i].startsWith(jobs[2][0] + ':')) errs.splice(i, 1);
            this._switchError = label0(prevMode) + ' 启动失败，已自动落到 ' + label0(fb.mode) + '（' + fb.url + '）';
            this._compLog('tunnel', 'startAll fallback', this._switchError);
          }
        } catch (e) { this._compLog('tunnel', 'startAll fallback error', String(e.message || e)); }
        this._switchState = null;
      }
      if (errs.length) {
        this.lastError = errs.join(' | ');
        this.log('startAll partial failed (watchdog will self-heal): ' + this.lastError);
        throw new Error(this.lastError);
      }
      this.log('startAll all ready (gateway+windows+browser+' + this.settings.tunnelMode + ')');
      return this.status();
    })();
    try { return await this._starting; } finally { this._starting = null; }
  }
  async ensureReady() {
    if (this._switchState) throw new Error('公网切换中（' + this._switchState.from + ' → ' + this._switchState.to + '），切换完成后再生成冷启动包');
    const st = this.status();
    if (st.ready) return st;
    await this.startAll();
    return this.status();
  }
  async _killChild(name) {
    const child = this[name];
    if (!child) return;
    try {
      if (name === 'cloudflared') this.cloudflared = null;
      if (name === 'windows') { this.windows = null; this.windowsReady = false; }
      
      const pid = child.pid;
      if (pid) await new Promise((resolve) => {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
        setTimeout(resolve, 5000);
      });
    } catch {}
  }
    // closeGateway=true 时（退出应用）连网关一起关。
  async stopAll(opts = {}) {
    this.powerShellJobs?.close();
    this._tunnelGen++; this._switchState = null;
    this._stopping = true;
    this.wantRunning = false;
    this._stopWatchdog();
    try { await this.controlSession.release('shutdown', true); }
    catch (error) { this.log('control shutdown release failed: ' + error.message); }
    clearInterval(this._controlPoll); this._controlPoll = null;
    for (const k of Object.keys(this._comp)) { this._comp[k].state = 'stopped'; this._comp[k].streak = 0; }
    this.log('stopAll: stopping all components' + (opts.closeGateway ? ' + gateway' : ''));
    if (this._restartTimers) { for (const k of Object.keys(this._restartTimers)) { clearTimeout(this._restartTimers[k]); this._restartTimers[k] = null; } }
    const keepWindows = this._keepWindowsOnStop(opts); // 独立常驻的 windows-mcp 不随 App 退出而杀
    if (!keepWindows) await this._killStale('windows'); // 先杀 windows-mcp/python 后代（保留 uv 根）
    await Promise.all([this._killChild('cloudflared'), keepWindows ? Promise.resolve() : this._killChild('windows'), this.stopTailscale().catch(() => {}), this.stopServerRelay().catch(() => {})]);
    await Promise.all([this._killStale('cloudflared'), keepWindows ? Promise.resolve() : this._killStale('windows')]);
    if (!keepWindows && await this._portOpen(this.settings.windowsPort, 800)) {
      this.log('stopAll: windows port still occupied, second cleanup pass');
      await this._killStale('windows');
    }

    this.publicUrl = '';
    this.cloudflaredLog = '';
    if (opts.closeGateway && this.gateway) {
      try { if (this.extSocket) this.extSocket.destroy(); } catch {}
      await new Promise((resolve) => { try { this.gateway.close(() => resolve()); } catch { resolve(); } setTimeout(resolve, 1500); });
      this.gateway = null; this.gatewayReady = false; this.extReady = false; this.extInfo = null; this.extBrowser = null;
    }
    this._stopping = false;
    this.log('stopAll done: all components stopped');
    return this.status();
  }
  status() {
    const committedUrl = this._committedUrl();
    const tunnelRunning = !this._switchState && (this.settings.tunnelMode === 'tailscale' ? !!(this.tsInfo.running && committedUrl) : this.settings.tunnelMode === 'server' ? !!(this.relayConnected && committedUrl) : !!(this.cloudflared && this.cloudflared.exitCode === null && committedUrl));
    if (Date.now() - this.tsInfo.checkedAt > 15000) this.probeTailscale().catch(() => {});
    const ready = !!(this.gatewayReady && this.windowsReady && this.browserReady && tunnelRunning);
    const tokenExp = this.tokenState ? this.tokenState.exp : 0;
    const tokenState = !tokenExp ? 'permanent' : (Date.now() > tokenExp ? 'expired' : 'active');
    return {
      ok: true,
      running: !!(this.windowsReady || tunnelRunning || false),
      ready,
      starting: !!this._starting,
      gateway: { ready: this.gatewayReady, port: this.settings.gatewayPort, state: this._comp.gateway.state, error: this._comp.gateway.error, fails: this._comp.gateway.fails },
      windows: { ready: this.windowsReady, running: !!(this.windows && this.windows.exitCode === null), port: this.settings.windowsPort, state: this._comp.windows.state, error: this._comp.windows.error, fails: this._comp.windows.fails },
      browser: {
        ready: this.browserReady, mode: this.settings.browserMode, extReady: this.extReady === true, extInfo: this.extInfo, extBrowser: this.extBrowser || null,
        port: this.settings.gatewayPort, state: this._comp.browser.state, error: this.extReady ? '' : this._comp.browser.error,
      },
      tunnel: { running: tunnelRunning, publicUrl: committedUrl, mode: this.settings.tunnelMode, switching: this._switchState ? { ...this._switchState } : null, state: this._switchState ? 'switching' : (this.settings.tunnelMode === 'tailscale' ? this._comp.tailscale.state : this.settings.tunnelMode === 'server' ? this._comp.server.state : this._comp.cloudflared.state), error: this._switchError || (this.settings.tunnelMode === 'tailscale' ? (this._comp.tailscale.error || this.tsInfo.error || '') : this.settings.tunnelMode === 'server' ? this._comp.server.error : this._comp.cloudflared.error), fails: this.settings.tunnelMode === 'tailscale' ? this._comp.tailscale.fails : this.settings.tunnelMode === 'server' ? this._comp.server.fails : this._comp.cloudflared.fails, tailscale: { ...this.tsInfo }, server: { url: this.settings.serverUrl || '', hasKey: !!this.serverKey, connected: !!this.relayConnected }, cfWarmUrl: (this.cloudflared && this.cloudflared.exitCode === null) ? (this._cfUrl || '') : '', cfRateLimitedUntil: this._cfRateLimitedUntil || 0 },
      publicUrl: committedUrl,
      auth: {
        duration: this.settings.authDuration, durationLabel: DURATION_LABEL[this.settings.authDuration],
        dirMode: this.settings.authDirMode, dir: this.settings.authDir,
        approveDangerous: this.settings.authApproveDangerous,
        tokenState, tokenExp, latestExp: tokenExp,
      },
      audit: this.audit.slice(-20).reverse(),
      lastError: (['gateway', 'windows', 'cloudflared', 'tailscale', 'server'].filter(k => this._comp[k].error && this._comp[k].state === 'failed').map(k => k + ': ' + this._comp[k].error).join(' | ')) || this.lastError || '',
      settings: { ...this.settings },
    };
  }
  defaultColdstartTemplate() { return DEFAULT_COLDSTART_TEMPLATE; }
  getColdstartTemplate() {
    try { const s = fs.readFileSync(this.coldstartTemplateFile, 'utf8'); if (s.trim()) return { template: s, custom: true }; } catch {}
    return { template: this.defaultColdstartTemplate(), custom: false };
  }
  saveColdstartTemplate(s) {
    const text = String(s || '').trim();
    if (!text) throw new Error('模板不能为空');
    fs.writeFileSync(this.coldstartTemplateFile, text + '\n');
    return this.getColdstartTemplate();
  }
  resetColdstartTemplate() { try { fs.unlinkSync(this.coldstartTemplateFile); } catch {} return this.getColdstartTemplate(); }
  buildColdstart() {
    if (this._switchState) throw new Error('公网切换中（' + this._switchState.from + ' → ' + this._switchState.to + '），切换完成后再生成冷启动包');
    const base = String(this._committedUrl() || '').replace(/\/+$/, '');
    if (!base) throw new Error('隧道地址尚未就绪或与当前方式不一致，请先启动 MCP 服务');
    if (this.settings.tunnelMode === 'cf' && !(this.cloudflared && this.cloudflared.exitCode === null)) throw new Error('Cloudflare 隧道未运行，冷启动包未生成');
    if (this.settings.tunnelMode === 'tailscale' && !this.tsInfo.running) throw new Error('Tailscale Funnel 未确认运行，冷启动包未生成');
    if (this.settings.tunnelMode === 'server' && !this.relayConnected) throw new Error('直达服务器中转未连接，冷启动包未生成');
    const issued = this.issueToken();
    const authLine = coldstartAuthLine(issued);
    const browserTools = BROWSER_TOOLS.map(x => x.name).join(', ');
    return this.getColdstartTemplate().template
      .split('{{TOKEN}}').join(issued.token)
      .split('{{BASE}}').join(base)
      .split('{{AUTH_LINE}}').join(authLine)
      .split('{{WINDOWS_TOOLS}}').join(WINDOWS_TOOLS)
      .split('{{BROWSER_TOOLS}}').join(browserTools);
  }

}
module.exports = { McpManager, BROWSER_TOOLS };
