// Arena 虚拟光标 —— 与桌面 ai-cursor.py 同款箭头（深灰 + 白描边）
// 纯视觉层，pointer-events:none，绝不拦截页面事件；只由自动化动作驱动，不跟随真实鼠标
(() => {
  if (window.__arenaCursorReady) return;
  window.__arenaCursorReady = true;

  // 72 CSS px logical canvas; desktop renderer applies the system DPI to this size.
  const A = 72;   // 箭头画布（CSS px）
  const MOVE_MS = 200;
  const R = 38;    // 点击波纹直径
  const PURPLE = "#1c1c21";          // shared dark charcoal
  const GREEN = "#22c55e";
  const BLUE = "#3b82f6";
  const SVG_NS = "http://www.w3.org/2000/svg";

  let host = null, arrowEl = null, ringEl = null, svgLayer = null;
  let last = { x: innerWidth / 2, y: innerHeight / 2 };
  let visual = { x: last.x, y: last.y };   // 当前视觉位置：被打断时从这里续走，不瞬跳
  let moving = false;                      // 手势进行中，seed 不得打断
  let moveRaf = null;
  let actionVersion = 0;
  function after(ms, fn) {
    const version = actionVersion;
    setTimeout(() => { if (version === actionVersion) fn(); }, ms);
  }

  function ensure() {
    if (host && document.documentElement.contains(host)) return;
    host = document.createElement("div");
    host.id = "arena-cursor-host";
    host.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483647;overflow:visible";

    // 空的 SVG 容器：背景脚本的批量光标(inlineCursor)用它判断光标是否已就绪
    svgLayer = document.createElementNS(SVG_NS, "svg");
    svgLayer.id = "arena-cursor-trails";
    svgLayer.style.cssText = "position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;overflow:visible";

    // 点击波纹
    ringEl = document.createElement("div");
    ringEl.id = "arena-cursor-ring";
    ringEl.style.cssText = "position:fixed;width:" + R + "px;height:" + R + "px;margin-left:" + (-R / 2) + "px;margin-top:" + (-R / 2) + "px;border-radius:50%;border:3px solid " + PURPLE + ";pointer-events:none;opacity:0;box-shadow:0 0 12px rgba(98,171,255,.55)";

    // 箭头：几何与桌面一致（144 画布、TIP(58,49)），按 108 CSS px 显示
    arrowEl = document.createElement("div");
    arrowEl.id = "arena-cursor-arrow";
    arrowEl.style.cssText = "position:fixed;left:0;top:0;width:" + A + "px;height:" + A + "px;margin-left:" + (-A * 58 / 144) + "px;margin-top:" + (-A * 49 / 144) + "px;pointer-events:none;transform:translate(" + last.x + "px," + last.y + "px);transition:transform 620ms cubic-bezier(.45,.05,.25,1);filter:drop-shadow(0 0 10px rgba(98,171,255,.45)) drop-shadow(0 2px 4px rgba(0,0,0,.35));opacity:1";
    // 白描边 + 深灰填充，双层描边模拟桌面版（白 13.4 / 深灰 7.2）
    arrowEl.innerHTML =
      '<svg width="' + A + '" height="' + A + '" viewBox="0 0 144 144" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M58 49 L64.8 86.4 L72.4 68.2 L92 66 Z" fill="#fcfcfc" stroke="#fcfcfc" stroke-width="13.4" stroke-linejoin="round"/>' +
      '<path d="M58 49 L64.8 86.4 L72.4 68.2 L92 66 Z" fill="' + PURPLE + '" stroke="' + PURPLE + '" stroke-width="7.2" stroke-linejoin="round"/></svg>';

    host.appendChild(svgLayer);
    host.appendChild(ringEl);
    host.appendChild(arrowEl);
    (document.body || document.documentElement).appendChild(host);
  }

  // 拟人路径：直线/微弧/S形/大弧随机混合 + 过冲回落 + 微抖动（模仿真实手腕轨迹）
  function _humanPath(from, to) {
    const dx = to.x - from.x, dy = to.y - from.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 24) return [to];
    const kind = Math.random();
    const side = Math.random() < 0.5 ? 1 : -1;
    const mids = [];
    if (kind < 0.30) {            // 直线（带极微手抖，不是每条都硬弯）
      const steps = Math.max(2, Math.round(dist / 90));
      for (let si = 1; si < steps; si++) {
        const t = si / steps;
        mids.push({ x: from.x + dx * t + (Math.random() - 0.5) * dist * 0.02, y: from.y + dy * t + (Math.random() - 0.5) * dist * 0.02 });
      }
    } else if (kind < 0.62) {     // 微弧
      const bow = side * dist * (0.06 + Math.random() * 0.10);
      mids.push({ x: from.x + dx * 0.5 - dy / dist * bow, y: from.y + dy * 0.5 + dx / dist * bow });
    } else if (kind < 0.85) {     // S 形
      const b1 = side * dist * (0.10 + Math.random() * 0.14);
      const b2 = -side * dist * (0.08 + Math.random() * 0.12);
      mids.push({ x: from.x + dx * 0.33 - dy / dist * b1, y: from.y + dy * 0.33 + dx / dist * b1 });
      mids.push({ x: from.x + dx * 0.72 - dy / dist * b2, y: from.y + dy * 0.72 + dx / dist * b2 });
    } else {                      // 大弧
      const bow = side * dist * (0.16 + Math.random() * 0.16);
      mids.push({ x: from.x + dx * 0.30 - dy / dist * bow, y: from.y + dy * 0.30 + dx / dist * bow });
      mids.push({ x: from.x + dx * 0.62 - dy / dist * bow * 0.8, y: from.y + dy * 0.62 + dx / dist * bow * 0.8 });
    }
    // 过冲点（5%~12% 超出目标）
    const over = 0.05 + Math.random() * 0.07;
    mids.push({ x: to.x + dx * over, y: to.y + dy * over });
    // Catmull-Rom 采样为密集点列
    const pts = [{ ...from }, ...mids, { ...to }];
    const out = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
      const seg = Math.max(6, Math.round(dist / 14));
      for (let j = 1; j <= seg; j++) {
        const t = j / seg, t2 = t * t, t3 = t2 * t;
        out.push({
          x: 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
          y: 0.5 * ((2 * p1.y) + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
        });
      }
    }
    out.push({ ...to });
    return out;
  }
  function moveTo(x, y) {
    ensure();
    const from = { ...visual };
    const to = { x, y };
    const pts = _humanPath(from, to);
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    const dur = Math.max(160, Math.min(480, 160 + dist * 0.35));
    arrowEl.style.transition = "none";
    arrowEl.style.opacity = "1";
    const version = actionVersion;
    const apply = (px, py) => { arrowEl.style.transform = "translate(" + px + "px, " + py + "px)"; visual = { x: px, y: py }; };
    const frame = (k) => {
      if (version !== actionVersion) return;
      const t = Math.min(1, (k * 16) / dur);
      const e = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
      const idx = e * (pts.length - 1);
      const i = Math.floor(idx), f = idx - i;
      const p = pts[i], q = pts[Math.min(pts.length - 1, i + 1)];
      apply(p.x + (q.x - p.x) * f, p.y + (q.y - p.y) * f);
      if (t < 1) setTimeout(() => frame(k + 1), 16);
      else { apply(to.x, to.y); moving = false; }
    };
    frame(0);
    last = { x, y };
  }

  function ripple(x, y, color) {
    ensure();
    ringEl.style.left = x + "px";
    ringEl.style.top = y + "px";
    ringEl.style.borderColor = color || PURPLE;
    ringEl.style.transition = "none";
    ringEl.style.transform = "scale(.35)";
    ringEl.style.opacity = "1";
    requestAnimationFrame(() => {
      ringEl.style.transition = "transform 470ms ease-out, opacity 470ms ease-out";
      ringEl.style.transform = "scale(1.9)";
      ringEl.style.opacity = "0";
    });
  }

  function center(el) {
    if (!el) return { x: last.x, y: last.y };
    const r = el.getBoundingClientRect();
    // 元素未渲染（尺寸为 0）时不能把光标移到 (0,0)，保持在原位置
    if (!r.width && !r.height) return { x: last.x, y: last.y };
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  // 接口供背景脚本调用：文字/状态已改为只在桌面顶部胶囊显示，页面内不再绘制
  window.__arenaCursor = {
    ready() { return true; },
    // 滚动时的手指滑动：正数向下滚动，光标从下往上划；负数相反
    swipe(el, lb) {
      actionVersion++;
      ensure();
      const px = Math.max(-3000, Math.min(3000, Number(lb) || 600));
      const dir = px > 0 ? 1 : -1;
      const doc = document.documentElement;
      const scrollable = (doc && doc.scrollHeight > innerHeight + 2) || (window.scrollY || 0) > 0;
      const x = Math.round(innerWidth * (0.5 + (Math.random() * 0.16 - 0.08)));
      const yA = innerHeight * (dir > 0 ? 0.72 : 0.28);
      const yB = innerHeight * (dir > 0 ? 0.28 : 0.72);
      // 认领滚动：pageKernel 看到 __arenaScrollClaim 就不再瞬移 scrollBy，页面跟随手指
      if (scrollable) { try { window.__arenaScrollClaim = px; } catch (e) {} }
      // 后台标签：Chrome 把 setTimeout 节流到 ~1Hz，逐帧手势会瘫 → 直接原生滚动保正确（前台才做手势）
      if (document.hidden) {
        try { window.scrollBy(0, px); } catch (e) {}
        try { window.__arenaScrollGesture = { claim: px, done: true }; } catch (e) {}
        last = { x, y: yB }; visual = { x, y: yB };
        arrowEl.style.transform = "translate(" + x + "px, " + yB + "px)";
        arrowEl.style.opacity = "1";
        return { x, y: yB };
      }
      try { window.__arenaScrollGesture = { claim: px, done: false }; } catch (e) {}
      const version = actionVersion;
      const finish = () => { moving = false; try { const g = window.__arenaScrollGesture; if (g && g.claim === px) g.done = true; } catch (e) {} };
      moving = true;
      moveTo(x, yA);   // 接近段：随机路径（直/弧混合）滑到起手位
      const d0 = Math.hypot(x - visual.x, yA - visual.y);
      const drift = 14 + Math.random() * 6;   // 惯性段手指前移量
      after(Math.max(160, Math.min(480, 160 + d0 * 0.35)) + 20, () => {
        if (version !== actionVersion) { finish(); return; }
        moving = true;
        const dragTotal = px * 0.82, momTotal = px * 0.18;
        const dragDur = Math.max(420, Math.min(950, 300 + Math.abs(px) * 0.55));
        const pts = _humanPath({ ...visual }, { x, y: yB });   // 拖拽段：随机直线/弧线混合
        const ease = (t) => 1 - Math.pow(1 - t, 2.4);
        let prevS = 0;
        const step = (k) => {
          if (version !== actionVersion) { finish(); return; }
          const t = Math.min(1, (k * 16) / dragDur);
          const s = ease(t);
          const dl = (s - prevS) * dragTotal; prevS = s;
          if (dl) { try { window.scrollBy(0, dl); } catch (e) {} }
          const idx = s * (pts.length - 1), i = Math.floor(idx), f = idx - i;
          const p = pts[i], q = pts[Math.min(pts.length - 1, i + 1)];
          const gx = p.x + (q.x - p.x) * f, gy = p.y + (q.y - p.y) * f;
          arrowEl.style.transform = "translate(" + gx + "px, " + gy + "px)";
          visual = { x: gx, y: gy };
          if (t < 1) { setTimeout(() => step(k + 1), 16); return; }
          let mPrev = 0; const mDur = 260 + Math.random() * 120;
          const mStep = (j) => {
            if (version !== actionVersion) { finish(); return; }
            const u = Math.min(1, (j * 16) / mDur);
            const e2 = 1 - Math.pow(1 - u, 2.2);
            const dm = e2 * momTotal - mPrev; mPrev = e2 * momTotal;
            if (dm) { try { window.scrollBy(0, dm); } catch (e) {} }
            const fy = yB - dir * e2 * drift;
            arrowEl.style.transform = "translate(" + gx + "px, " + fy + "px)";
            visual = { x: gx, y: fy };
            if (u < 1) { setTimeout(() => mStep(j + 1), 16); return; }
            last = { x, y: fy };
            let bPrev = 0;
            const bStep = (h) => {
              if (version !== actionVersion) { finish(); return; }
              const w = Math.min(1, (h * 16) / 160);
              const bs = Math.sin(w * Math.PI) * (-dir) * 9;
              const db = bs - bPrev; bPrev = bs;
              if (db) { try { window.scrollBy(0, db); } catch (e) {} }
              if (w < 1) { setTimeout(() => bStep(h + 1), 16); return; }
              finish();
            };
            bStep(0);
          };
          mStep(0);
        };
        step(0);
      });
      return { x, y: yB };
    },
    point(el) { actionVersion++; const c = center(el); moveTo(c.x, c.y); return c; },
    click(el) {
      actionVersion++;
      const c = center(el);
      const t = Math.max(160, Math.min(480, 160 + Math.hypot(c.x - last.x, c.y - last.y) * 0.35));
      moveTo(c.x, c.y);
      after(t, () => {
        arrowEl.style.transform = `translate(${c.x}px, ${c.y}px) scale(.92)`;
        ripple(c.x, c.y, PURPLE);
      });
      after(t + 120, () => { arrowEl.style.transform = `translate(${c.x}px, ${c.y}px) scale(1)`; });
      return c;
    },
    type(el) { actionVersion++; const c = center(el); const t = Math.max(160, Math.min(480, 160 + Math.hypot(c.x - last.x, c.y - last.y) * 0.35)); moveTo(c.x, c.y); after(t, () => ripple(c.x, c.y, GREEN)); return c; },
    peek(el) { actionVersion++; const c = center(el); ripple(c.x, c.y, BLUE); return c; },
    seed(x, y) { ensure(); if (moving) return; last = { x: Number(x) || last.x, y: Number(y) || last.y }; visual = { x: last.x, y: last.y }; arrowEl.style.transition = "none"; arrowEl.style.transform = "translate(" + last.x + "px, " + last.y + "px)"; arrowEl.style.opacity = "1"; },
    status() {},
    hide() {},
    idle() {}
  };

  ensure();
})();
