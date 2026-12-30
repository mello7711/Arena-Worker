// 轮转日志工具（CommonJS，主进程与 mcp-manager 共用）：
// 单文件超过 maxBytes 时把 file 挪到 file.1 … file.<maxFiles>，再写新文件（默认 5MB × 5 份）。
'use strict';
const fs = require('node:fs');
const path = require('node:path');

function rotateFiles(file, maxFiles) {
  try { if (fs.existsSync(file + '.' + maxFiles)) fs.unlinkSync(file + '.' + maxFiles); } catch {}
  for (let i = maxFiles - 1; i >= 1; i--) {
    const from = file + '.' + i, to = file + '.' + (i + 1);
    try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch {}
  }
  try { if (fs.existsSync(file)) fs.renameSync(file, file + '.1'); } catch {}
}

/** 返回 write(line) 函数：追加一行；写入前若会超过 maxBytes 先轮转。任何错误静默忽略。 */
function createRotatingLog(file, opts = {}) {
  const maxBytes = Math.max(1024, Number(opts.maxBytes) || 5 * 1024 * 1024);
  const maxFiles = Math.max(1, Number(opts.maxFiles) || 5);
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch {}
  return function write(line) {
    try {
      const text = String(line == null ? '' : line);
      const out = text.endsWith('\n') ? text : text + '\n';
      let size = 0;
      try { size = fs.statSync(file).size; } catch {}
      if (size > 0 && size + Buffer.byteLength(out, 'utf8') > maxBytes) rotateFiles(file, maxFiles);
      fs.appendFileSync(file, out);
    } catch {}
  };
}

module.exports = { createRotatingLog, rotateFiles };
