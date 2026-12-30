// Arena 虚拟光标 —— 与桌面 ai-cursor.py 同款箭头（深灰 + 白描边）
// 纯视觉层，pointer-events:none，绝不拦截页面事件；只由自动化动作驱动，不跟随真实鼠标
(() => {
  if (window.__arenaCursorReady) return;
  window.__arenaCursorReady = true;

  // 108 CSS px logical canvas; desktop renderer applies the system DPI to this size.
  const A = 108;   // 箭头画布（CSS px）
  const MOVE_MS = 200;
  const R = 56;    // 点击波纹直径
  const PURPLE = "#1c1c21";          // shared dark charcoal
  const GREEN = "#22c55e";
  const BLUE = "#3b82f6";
  const SVG_NS = "http://www.w3.org/2000/svg";

  let host = null, arrowEl = null, ringEl = null, svgLayer = null;
  let last = { x: innerWidth / 2, y: innerHeight / 2 };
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

  function moveTo(x, y) {
    ensure();
    arrowEl.style.transition = `transform ${MOVE_MS}ms cubic-bezier(.22,.61,.36,1)`;
    arrowEl.style.transform = `translate(${x}px, ${y}px)`;
    arrowEl.style.opacity = "1";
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
      const dy = Number(lb) || 600;
      const x = innerWidth / 2;
      const y1 = dy > 0 ? innerHeight * 0.72 : innerHeight * 0.28;
      const y2 = dy > 0 ? innerHeight * 0.28 : innerHeight * 0.72;
      moveTo(x, y1);
      after(MOVE_MS, () => moveTo(x, y2));
      return { x, y: y2 };
    },
    point(el) { actionVersion++; const c = center(el); moveTo(c.x, c.y); return c; },
    click(el) {
      actionVersion++;
      const c = center(el);
      moveTo(c.x, c.y);
      after(MOVE_MS, () => {
        arrowEl.style.transform = `translate(${c.x}px, ${c.y}px) scale(.92)`;
        ripple(c.x, c.y, PURPLE);
      });
      after(MOVE_MS + 120, () => { arrowEl.style.transform = `translate(${c.x}px, ${c.y}px) scale(1)`; });
      return c;
    },
    type(el) { actionVersion++; const c = center(el); moveTo(c.x, c.y); ripple(c.x, c.y, GREEN); return c; },
    peek(el) { actionVersion++; const c = center(el); ripple(c.x, c.y, BLUE); return c; },
    status() {},
    hide() {},
    idle() {}
  };

  ensure();
})();
