// 邮箱密码一键登录（可插拔模块）。
// 默认不启用：账户菜单里打开「邮箱密码登录模块」开关后才会被加载；删掉本文件即彻底卸载，主程序其它功能不受影响。
// 主程序只借给本模块 ctx = { ensurePage, page, go, trace }，登录动作在当前账号分区的官网页面内完成（与官网登录表单走同一个接口）。
module.exports = {
  id: 'email-login',
  name: '邮箱密码登录',

  // 用邮箱密码登录当前分区里的官网。成功后回到 agent 页，账户库会自动把这个邮箱登记进来。
  async login(ctx, { email, password }) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || ''))) throw Error('邮箱格式不对');
    if (!password) throw Error('请输入密码');
    await ctx.ensurePage();
    const result = JSON.parse(await ctx.page(
      `fetch('/nextjs-api/sign-in/email',{method:'POST',headers:{'Content-Type':'application/json'},body:${JSON.stringify(JSON.stringify({ email, password }))}})`
      + `.then(async r=>JSON.stringify({status:r.status,text:(await r.text()).slice(0,300)})).catch(e=>JSON.stringify({status:0,text:String(e)}))`,
      20000
    ));
    if (result.status !== 200) {
      let detail = String(result.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      try { const parsed = JSON.parse(result.text); if (parsed && typeof parsed.error === 'string') detail = parsed.error; } catch {}
      if (result.status === 0) throw Error('官网页面没有响应，请重试');
      if (result.status === 429 || /just a moment/i.test(result.text)) throw Error('登录被限流，请稍后再试');
      if (result.status === 401 && /invalid_credentials/i.test(result.text)) throw Error('邮箱或密码不对');
      throw Error('官网返回 HTTP ' + result.status + '：' + detail);
    }
    await ctx.go('https://arena.ai/agent');
    ctx.trace('email-login ok: ' + String(email).toLowerCase());
    return { ok: true };
  }
};
