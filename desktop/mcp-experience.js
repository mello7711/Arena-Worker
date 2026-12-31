/* Shared presentation state. No credentials, paths or private URLs leave this model. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.McpExperience = factory();
})(typeof globalThis === 'object' ? globalThis : this, function () {
  function summarize(status = {}) {
    const gateway = status.gateway || {}, desktop = status.windows || {};
    const browser = status.browser || {}, tunnel = status.tunnel || {}, auth = status.auth || {};
    const expired = auth.tokenState === 'expired' || (auth.tokenExp > 0 && auth.tokenExp <= Date.now());
    const authorized = ['active', 'permanent'].includes(auth.tokenState) && !expired;
    const remote = !!(gateway.ready && tunnel.running && !tunnel.switching && authorized);
    const checks = [
      { id: 'auth', title: '操作授权', ok: authorized, detail: expired ? '授权已过期，请保存授权设置后重新发送冷启动包。' : authorized ? '授权有效，可在授权页调整范围和时长。' : '请先设置操作范围与授权时长。', section: 'auth', action: '设置授权' },
      { id: 'gateway', title: '本机网关', ok: !!gateway.ready, detail: gateway.ready ? '本机工具入口已启动。' : '网关尚未就绪，请等待服务启动后重新检查。', section: 'status', action: '查看状态' },
      { id: 'desktop', title: '电脑工具', ok: !!desktop.ready, detail: desktop.ready ? '桌面、文件与命令服务已就绪。' : '电脑服务尚未就绪，可查看错误后重新检查。', section: 'status', action: '查看状态' },
      { id: 'tunnel', title: '公网连接', ok: !!(tunnel.running && !tunnel.switching), detail: tunnel.switching ? '连接方式切换中，请等待完成。' : tunnel.running ? '连接进程报告运行中；请在会话中调用工具确认端到端可用。' : '选择一种连接方式，再启动公网。遇到 429 时先等待冷却。', section: 'status', action: '设置连接' },
      { id: 'browser', title: '浏览器扩展', optional: true, ok: !!browser.extReady, detail: browser.extReady ? 'Arena Bridge 已连接。' : '控制 Chrome / Edge 时需要；仅做桌面任务可暂时跳过。', section: 'browser', action: '连接扩展' },
    ];
    let title = '准备连接你的电脑', detail = '先设置授权，再建立连接，最后把冷启动包交给当前会话。', section = 'auth', action = '设置授权';
    if (expired) { title = '授权已过期'; detail = '保存新的授权时长后，重新生成冷启动包。'; }
    else if (tunnel.switching) { title = '正在切换连接'; detail = '切换完成前，请暂缓生成冷启动包。'; section = 'status'; action = '查看连接'; }
    else if (remote) { title = desktop.ready ? '可以连接当前会话' : '浏览器连接已准备，电脑工具待就绪'; detail = '发送冷启动包后，让模型执行一次小任务，确认实际调用成功。'; section = 'coldstart'; action = '准备冷启动包'; }
    else if (authorized) { title = gateway.ready ? '本机已就绪，等待公网连接' : '等待本机服务就绪'; detail = '检查下方运行状态，建立公网连接后再发送冷启动包。'; section = 'status'; action = '查看连接'; }
    return { title, detail, section, action, remote, checks, badge: tunnel.switching ? '连接切换中' : remote ? '连接已准备' : gateway.ready ? '仅本机就绪' : '网关待就绪' };
  }
  function diagnosticReport(status, version) {
    const model = summarize(status);
    return JSON.stringify({ product: 'Arena Worker', version, capturedAt: new Date().toISOString(), scope: '组件状态快照；不代表云端调用已验证', checks: model.checks.map(({ id, ok, optional }) => ({ id, ready: ok, optional: !!optional })), authorization: status?.auth?.tokenState || 'unknown', connectionMode: ['cf', 'tailscale', 'server'].includes(status?.tunnel?.mode) ? status.tunnel.mode : 'unknown', switching: !!status?.tunnel?.switching }, null, 2);
  }
  return { summarize, diagnosticReport };
});
