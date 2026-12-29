// 改会话名：直接调官网的历史 PATCH 接口（agent 会话的 type 是 "agentic"）。
// 旧实现依赖官方侧栏里的重命名菜单，但桌面壳隐藏了官方侧栏，导致取不到菜单行。
export async function renameConversation(page, sessionId, title) {
  if (!/^[a-f0-9-]{36}$/i.test(sessionId)) throw Error('Invalid conversation id');
  const value = String(title).slice(0, 100);
  const result = await page.evaluate(async ({ id, title }) => {
    try {
      const res = await fetch(`/api/history/agentic/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      const text = await res.text().catch(() => '');
      return { ok: res.ok, status: res.status, text: text.slice(0, 200) };
    } catch (e) {
      return { ok: false, status: 0, text: String((e && e.message) || e) };
    }
  }, { id: sessionId, title: value });
  if (result && result.ok) return value;
  const detail = [result && result.status ? `HTTP ${result.status}` : '', (result && result.text) || ''].filter(Boolean).join(' ');
  throw Error('改会话名失败' + (detail ? '：' + detail : ''));
}
