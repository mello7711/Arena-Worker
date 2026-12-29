'use strict';
// 本机 Agent 接力：只读扫描各 Agent 的本地会话文件，生成接力包。
// 支持：Codex（session_index 标题 + rollout jsonl/.zst）、ZCode（rollout model-io）、
// WorkBuddy（projects jsonl ai-title）、Claude Code（~/.claude/projects jsonl，有才显示）。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const readline = require('node:readline');

const HOME = os.homedir();
let lastScan = new Map(); // `${agent}:${id}` -> {agent,id,title,file,cwd,updatedAt}

function walk(dir, pred, out = [], depth = 0) {
  if (depth > 6 || !fs.existsSync(dir)) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, pred, out, depth + 1);
    else if (pred(e.name)) out.push(p);
  }
  return out;
}
function statSafe(p) { try { return fs.statSync(p); } catch { return null; } }
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(c => {
      if (typeof c === 'string') return c;
      if (c && typeof c.text === 'string') return c.text;
      if (c && c.type === 'tool_result') return '';
      return '';
    }).filter(Boolean).join('\n');
  }
  return '';
}
const INJECTED = [
  /^<system-reminder/i, /^<environment_context/i, /^# AGENTS\.md/i,
  /^<user_instructions/i, /^<INSTRUCTIONS>/i, /^# Environment\b/i,
  /^<local-command/i, /^Caveat: The messages below/i,
  /^This session is being continued from a previous conversation/i,
];
function isInjected(t) {
  const s = String(t || '').trim();
  if (!s) return true;
  return INJECTED.some(r => r.test(s));
}
function cleanTitle(t, fallback) {
  const s = String(t || '').replace(/[#>*`_~|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (s ? s.slice(0, 80) : fallback) || '未命名对话';
}
function redact(s) {
  return String(s || '')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/g, '[已脱敏]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[已脱敏]')
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|cookie|secret)\s*[:=]\s*)[^\s"',}]{6,}/gi, '$1[已脱敏]');
}

// 读取文件头部若干行（plain 或 .zst 流式解压，只取头部）
async function headLines(file, maxLines = 60, maxBytes = 4 * 1024 * 1024) {
  const lines = [];
  try {
    let input = fs.createReadStream(file);
    if (file.endsWith('.zst')) {
      if (typeof zlib.createZstdDecompress !== 'function') return lines;
      input = input.pipe(zlib.createZstdDecompress());
    }
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let bytes = 0;
    for await (const line of rl) {
      lines.push(line); bytes += line.length;
      if (lines.length >= maxLines || bytes > maxBytes) break;
    }
    rl.close(); input.destroy();
  } catch {}
  return lines;
}
// 尾读最后若干行（plain 文件按字节尾读；.zst 全量流式只保留尾部行）
async function tailLines(file, maxLines = 4000) {
  const st = statSafe(file); if (!st) return [];
  if (!file.endsWith('.zst') && st.size > 8 * 1024 * 1024) {
    const len = Math.min(st.size, 8 * 1024 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const parts = buf.toString('utf8').split(/\r?\n/);
    return parts.slice(1).slice(-maxLines); // 首行可能截断
  }
  const lines = [];
  try {
    let input = fs.createReadStream(file);
    if (file.endsWith('.zst')) {
      if (typeof zlib.createZstdDecompress !== 'function') return lines;
      input = input.pipe(zlib.createZstdDecompress());
    }
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of rl) { lines.push(line); if (lines.length > maxLines) lines.shift(); }
  } catch {}
  return lines;
}

// ---------- Codex ----------
async function scanCodex() {
  const base = path.join(HOME, '.codex');
  if (!fs.existsSync(base)) return null;
  const titles = new Map();
  const idx = path.join(base, 'session_index.jsonl');
  if (fs.existsSync(idx)) {
    for (const line of fs.readFileSync(idx, 'utf8').split(/\r?\n/)) {
      try { const j = JSON.parse(line); if (j.id) titles.set(j.id, j); } catch {}
    }
  }
  const files = [
    ...walk(path.join(base, 'sessions'), n => /\.jsonl(\.zst)?$/.test(n)),
    ...walk(path.join(base, 'archived_sessions'), n => /\.jsonl(\.zst)?$/.test(n)),
  ];
  const byId = new Map();
  for (const f of files) {
    const m = path.basename(f).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (!m) continue;
    const id = m[1];
    const st = statSafe(f); if (!st) continue;
    const prev = byId.get(id);
    if (!prev || st.mtimeMs > prev.mtimeMs) byId.set(id, { file: f, mtimeMs: st.mtimeMs });
  }
  const sessions = [...byId.entries()].map(([id, v]) => {
    const meta = titles.get(id);
    return {
      agent: 'codex', id, file: v.file,
      title: cleanTitle(meta && meta.thread_name, 'Codex 对话 ' + id.slice(0, 8)),
      updatedAt: (meta && meta.updated_at) || new Date(v.mtimeMs).toISOString(),
      mtimeMs: v.mtimeMs, cwd: '',
    };
  }).sort((a, b) => (Date.parse(b.updatedAt) || b.mtimeMs) - (Date.parse(a.updatedAt) || a.mtimeMs));
  // 全部显示不截断；补 cwd 与缺失标题（只读头部，分批并发）
  for (let i = 0; i < sessions.length; i += 16) {
    await Promise.all(sessions.slice(i, i + 16).map(async (s) => {
      const needTitle = s.title.startsWith('Codex 对话 ');
      const lines = await headLines(s.file, needTitle ? 60 : 3, 2 * 1024 * 1024);
      for (const line of lines) {
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.type === 'session_meta' && j.payload && j.payload.cwd && !s.cwd) s.cwd = j.payload.cwd;
        if (needTitle && j.type === 'response_item' && j.payload && j.payload.type === 'message' && j.payload.role === 'user') {
          const t = textOf(j.payload.content).trim();
          if (t && !isInjected(t)) { s.title = cleanTitle(t, s.title); break; }
        }
      }
    }));
  }
  return sessions.length ? { id: 'codex', name: 'Codex', sessions } : null;
}
async function packCodex(s) {
  const lines = await tailLines(s.file, 6000);
  const msgs = [];
  let cwd = s.cwd || '';
  for (const line of lines) {
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.type === 'session_meta' && j.payload && j.payload.cwd) cwd = j.payload.cwd;
    if (j.type === 'response_item' && j.payload && j.payload.type === 'message' &&
        (j.payload.role === 'user' || j.payload.role === 'assistant')) {
      const t = textOf(j.payload.content).trim();
      if (t && !isInjected(t)) msgs.push({ role: j.payload.role, text: t });
    }
  }
  return { msgs, cwd };
}

// ---------- ZCode ----------
// 真实会话在 ~/.zcode/cli/db/db.sqlite 的 session/message/part 表（本机 55 个）；
// rollout 目录只有少数几个，只作补充合并，不能只读 rollout。
async function scanZcode() {
  const byId = new Map();
  try {
    const { DatabaseSync } = require('node:sqlite');
    const dbFile = path.join(HOME, '.zcode', 'cli', 'db', 'db.sqlite');
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const rows = db.prepare('select id,title,directory,path,time_updated,task_type,parent_id from session where time_deleted is null order by time_updated desc').all();
      for (const r of rows) {
        byId.set(r.id, {
          agent: 'zcode', id: r.id, file: dbFile, source: 'zcode-db',
          title: cleanTitle(r.title, 'ZCode 对话 ' + String(r.id).slice(5, 13)),
          updatedAt: new Date(r.time_updated).toISOString(), mtimeMs: r.time_updated,
          cwd: r.directory || r.path || '',
          kind: r.task_type === 'subagent_child' ? '子对话' : r.task_type === 'fork' ? '分支' : '',
        });
      }
    } finally { db.close(); }
  } catch {}
  const dir = path.join(HOME, '.zcode', 'cli', 'rollout');
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.jsonl'))) {
      const f = path.join(dir, name);
      const st = statSafe(f); if (!st) continue;
      const idm = name.match(/sess_([0-9a-f-]{36})/i);
      const id = idm ? 'sess_' + idm[1] : path.basename(f, '.jsonl');
      if (byId.has(id)) continue;
      let title = '', cwd = '';
      const lines = await headLines(f, 2, 16 * 1024 * 1024);
      for (const line of lines) {
        let j; try { j = JSON.parse(line); } catch { continue; }
        for (const m of ((j.request && j.request.messages) || [])) {
          const t = textOf(m.content);
          const cm = t.match(/Primary working directory:\s*([^\n]+)/);
          if (cm && !cwd) cwd = cm[1].trim();
          if (!title && m.role === 'user' && !isInjected(t)) title = t;
        }
        if (title) break;
      }
      byId.set(id, {
        agent: 'zcode', id, file: f, source: 'zcode-rollout',
        title: cleanTitle(title, 'ZCode 对话 ' + id.slice(5, 13)),
        updatedAt: new Date(st.mtimeMs).toISOString(), mtimeMs: st.mtimeMs, cwd, kind: '',
      });
    }
  }
  const sessions = [...byId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
  return sessions.length ? { id: 'zcode', name: 'ZCode', sessions } : null;
}
async function packZcode(s) {
  if (s.source === 'zcode-db') {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(s.file, { readOnly: true });
    try {
      const rows = db.prepare(
        'select m.id mid, m.data md, p.data pd from message m left join part p on p.message_id = m.id ' +
        'where m.session_id = ? and m.id in (select id from message where session_id = ? order by sequence desc limit 300) ' +
        'order by m.sequence, p.sequence').all(s.id, s.id);
      const byMsg = new Map();
      for (const r of rows) {
        let role = '';
        try { role = JSON.parse(r.md).role || ''; } catch {}
        if (role !== 'user' && role !== 'assistant') continue;
        if (!byMsg.has(r.mid)) byMsg.set(r.mid, { role, texts: [] });
        try { const pd = JSON.parse(r.pd || '{}'); if (pd.type === 'text' && pd.text) byMsg.get(r.mid).texts.push(pd.text); } catch {}
      }
      const msgs = [...byMsg.values()].map(m => ({ role: m.role, text: m.texts.join('\n').trim() }))
        .filter(m => m.text && !isInjected(m.text));
      return { msgs, cwd: s.cwd || '' };
    } finally { db.close(); }
  }
  const lines = await tailLines(s.file, 3);
  let msgs = [], cwd = s.cwd || '';
  for (let i = lines.length - 1; i >= 0; i--) {
    let j; try { j = JSON.parse(lines[i]); } catch { continue; }
    const reqMsgs = (j.request && j.request.messages) || [];
    for (const m of reqMsgs) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const t = textOf(m.content).trim();
      const cm = t.match(/Primary working directory:\s*([^\n]+)/);
      if (cm && !cwd) cwd = cm[1].trim();
      if (t && !isInjected(t)) msgs.push({ role: m.role, text: t });
    }
    const resp = j.response || {};
    const rt = textOf(resp.content || resp.text || (resp.message && resp.message.content)).trim();
    if (rt) msgs.push({ role: 'assistant', text: rt });
    if (msgs.length) break;
  }
  return { msgs, cwd };
}

// ---------- WorkBuddy / Claude Code（jsonl message 形态相近） ----------
async function scanJsonlAgent(agentId, name, base) {
  if (!fs.existsSync(base)) return null;
  const files = walk(base, n => n.endsWith('.jsonl'));
  const sessions = [];
  for (const f of files) {
    const st = statSafe(f); if (!st || st.size < 200) continue;
    let title = '', cwd = '', sid = path.basename(f, '.jsonl');
    const lines = await headLines(f, 80, 2 * 1024 * 1024);
    for (const line of lines) {
      let j; try { j = JSON.parse(line); } catch { continue; }
      if (j.sessionId) sid = j.sessionId;
      if (j.cwd && !cwd) cwd = j.cwd;
      if (j.type === 'ai-title' && j.aiTitle) title = j.aiTitle;
      if (!title && (j.type === 'message' || j.type === 'user') && (j.role === 'user' || (j.message && j.message.role === 'user'))) {
        const t = textOf(j.content || (j.message && j.message.content));
        if (!isInjected(t)) title = t;
      }
    }
    sessions.push({
      agent: agentId, id: sid, file: f,
      title: cleanTitle(title, name + ' 对话 ' + String(sid).slice(0, 8)),
      updatedAt: new Date(st.mtimeMs).toISOString(), mtimeMs: st.mtimeMs, cwd,
    });
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return sessions.length ? { id: agentId, name, sessions } : null;
}
async function packJsonl(s) {
  const lines = await tailLines(s.file, 4000);
  const msgs = []; let cwd = s.cwd || '';
  for (const line of lines) {
    let j; try { j = JSON.parse(line); } catch { continue; }
    if (j.cwd && !cwd) cwd = j.cwd;
    const role = j.role || (j.message && j.message.role) || (j.type === 'user' ? 'user' : j.type === 'assistant' ? 'assistant' : '');
    if (role !== 'user' && role !== 'assistant') continue;
    const t = textOf(j.content || (j.message && j.message.content)).trim();
    if (t && !isInjected(t)) msgs.push({ role, text: t });
  }
  return { msgs, cwd };
}

async function listRelayAgents() {
  const results = await Promise.all([
    scanCodex().catch(() => null),
    scanZcode().catch(() => null),
    scanJsonlAgent('workbuddy', 'WorkBuddy', path.join(HOME, '.workbuddy', 'projects')).catch(() => null),
    scanJsonlAgent('claude', 'Claude Code', path.join(HOME, '.claude', 'projects')).catch(() => null),
  ]);
  const agents = results.filter(Boolean);
  lastScan = new Map();
  for (const a of agents) for (const s of a.sessions) lastScan.set(a.id + ':' + s.id, s);
  return {
    ok: true,
    agents: agents.map(a => ({
      id: a.id, name: a.name, count: a.sessions.length,
      sessions: a.sessions.map(s => ({ id: s.id, title: s.title, updatedAt: s.updatedAt, cwd: s.cwd || '', kind: s.kind || '' })),
    })),
  };
}

async function buildRelayPack(agentId, sessionId) {
  if (!lastScan.size) await listRelayAgents();
  const s = lastScan.get(agentId + ':' + sessionId);
  if (!s) throw Error('找不到这个本机对话，请点刷新后重试');
  let r;
  if (agentId === 'codex') r = await packCodex(s);
  else if (agentId === 'zcode') r = await packZcode(s);
  else r = await packJsonl(s);
  // 去重相邻重复、截断
  const msgs = [];
  for (const m of r.msgs) {
    if (msgs.length && msgs[msgs.length - 1].role === m.role && msgs[msgs.length - 1].text === m.text) continue;
    msgs.push({ role: m.role, text: m.text.slice(0, 2000) });
  }
  const recent = msgs.slice(-40);
  const agentName = { codex: 'Codex', zcode: 'ZCode', workbuddy: 'WorkBuddy', claude: 'Claude Code' }[agentId] || agentId;
  const head = [
    '【接力包】请接力继续下面这个本机 Agent 对话的任务，先读上下文再接着做，不要从头重问。',
    '来源：' + agentName,
    '对话标题：' + s.title,
    '会话 ID：' + s.id,
    '工作目录：' + (r.cwd || s.cwd || '（未记录）'),
    '会话文件：' + s.file,
    '最后更新：' + s.updatedAt,
    '说明：以下是该对话最近 ' + recent.length + ' 条用户/助手消息（已过滤系统注入与工具调用，密钥类内容已脱敏）。',
    '',
    '--- 最近对话 ---',
  ].join('\n');
  let body = recent.map(m => (m.role === 'user' ? '【用户】' : '【助手】') + '\n' + m.text).join('\n\n');
  if (!body) body = '（没读到可用的用户/助手消息，请根据上面的会话文件路径自行读取）';
  let pack = redact(head + '\n' + body);
  if (pack.length > 24000) pack = pack.slice(0, 24000) + '\n…（接力包已截断）';
  return { pack, title: s.title, chars: pack.length, messages: recent.length };
}

module.exports = { listRelayAgents, buildRelayPack };
