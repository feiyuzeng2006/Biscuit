// Biscuit Pass page interactions: FluidHover spring highlight, circular theme ripple,
// live transparent ledger breakdown, and browser-direct /v1/quota check.
(() => {
  "use strict";
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const USD_CNY = 7.25;

  const PLANS = {
    starter: {
      title: "轻量档 · Starter（¥19 / 30 天）费用构成",
      cny: 19,
      usd: 2,
    },
    pro: {
      title: "主力档 · Pro（¥49 / 30 天）费用构成",
      cny: 49,
      usd: 5.3,
    },
    max: {
      title: "重度档 · Max（¥99 / 30 天）费用构成",
      cny: 99,
      usd: 11,
    },
  };

  // Critically damped spring (same math as Feiyu's blog components.js)
  function springMotion(draw) {
    const omega = (2 * Math.PI) / 150;
    let position = [];
    let velocity = [];
    let target = [];
    let updated = 0;
    let frame = 0;

    function advance(now) {
      const elapsed = Math.max(0, now - updated);
      const decay = Math.exp(-omega * elapsed);
      position = position.map((v, i) => {
        const offset = v - target[i];
        const carry = velocity[i] + omega * offset;
        const dist = offset + carry * elapsed;
        if (offset * dist <= 0) {
          velocity[i] = 0;
          return target[i];
        }
        velocity[i] = (carry - omega * dist) * decay;
        return target[i] + dist * decay;
      });
      updated = now;
    }

    function stop() { if (frame) cancelAnimationFrame(frame); frame = 0; }
    function jump(dest) { stop(); target = position = dest; velocity = dest.map(() => 0); draw(position); }
    function tick() {
      advance(performance.now());
      if (reducedMotion.matches || position.every((v, i) =>
        Math.abs(v - target[i]) < 0.25 && Math.abs(velocity[i]) < 0.01)) {
        jump(target);
        return;
      }
      draw(position);
      frame = requestAnimationFrame(tick);
    }
    return {
      move(dest, snap) {
        if (snap || !position.length || reducedMotion.matches) return jump(dest);
        if (dest.every((v, i) => v === target[i])) return;
        target = dest;
        updated = performance.now();
        if (!frame) frame = requestAnimationFrame(tick);
      },
      stop,
    };
  }

  class FluidHover {
    constructor(root) {
      this.root = root;
      this.itemSel = root.getAttribute("data-fluid-items") || null;
      this.items = [];
      this.rects = [];
      this.active = -1;
      const hl = document.createElement(root.matches("ul, ol") ? "li" : "span");
      hl.className = "fh";
      hl.setAttribute("aria-hidden", "true");
      root.appendChild(hl);
      this.hl = hl;
      const geom = hl.animate([], { duration: 1, fill: "both" });
      geom.pause();
      geom.currentTime = 0;
      this.motion = springMotion((box) => {
        geom.effect.setKeyframes([{
          offset: 0,
          transform: `translate(${box[0]}px, ${box[1]}px)`,
          width: `${Math.max(0, box[2])}px`,
          height: `${Math.max(0, box[3])}px`,
        }]);
      });
      root.addEventListener("pointermove", (e) => {
        if (e.pointerType !== "mouse") return;
        this.set(this.indexOf(e.target));
      });
      root.addEventListener("pointerleave", (e) => {
        if (e.pointerType !== "mouse") return;
        this.set(-1);
      });
      if (window.ResizeObserver) new ResizeObserver(() => this.measure(true)).observe(root);
      this.refresh();
    }
    refresh() {
      const raw = this.itemSel ? this.root.querySelectorAll(this.itemSel) : this.root.children;
      this.items = Array.from(raw).filter((el) => !el.hidden && !el.classList.contains("fh"));
      this.rects = null;
      this.set(-1);
    }
    measure(snap) {
      this.rects = this.items.map((el) => {
        let x = 0, y = 0, n = el;
        while (n && n !== this.root) { x += n.offsetLeft; y += n.offsetTop; n = n.offsetParent; }
        return { x, y, w: el.offsetWidth, h: el.offsetHeight };
      });
      if (this.active >= 0) this.motion.move(Object.values(this.rects[this.active]), snap);
    }
    indexOf(t) { return this.items.findIndex((el) => el.contains(t)); }
    set(i) {
      if (i === this.active) return;
      if (i >= 0 && !this.rects) this.measure(true);
      const prev = this.active;
      this.active = i;
      if (i < 0 || !this.rects?.[i]) {
        this.motion.stop();
        this.hl.classList.remove("shown");
        return;
      }
      const r = this.rects[i];
      this.motion.move([r.x, r.y, r.w, r.h], prev < 0);
      this.hl.classList.add("shown");
    }
  }

  document.querySelectorAll("[data-fluid]").forEach((el) => new FluidHover(el));

  // Theme toggle with circular View Transition ripple
  const themeBtn = document.getElementById("theme-toggle");
  const root = document.documentElement;
  function syncThemeMeta() {
    const dark = root.dataset.theme === "dark";
    themeBtn?.setAttribute("aria-pressed", String(dark));
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark ? "#171717" : "#FFFFFF";
  }
  syncThemeMeta();
  themeBtn?.addEventListener("click", () => {
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    const apply = () => {
      root.dataset.theme = next;
      syncThemeMeta();
      try { localStorage.setItem("biscuit-pass-theme", next); } catch {}
    };
    root.dataset.themeAnimated = "";
    if (reducedMotion.matches || typeof document.startViewTransition !== "function") {
      apply();
      return;
    }
    const rect = themeBtn.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    root.dataset.themeTransition = "";
    const tr = document.startViewTransition(apply);
    tr.ready.then(() => {
      root.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 360, easing: "cubic-bezier(0.22, 1, 0.36, 1)", pseudoElement: "::view-transition-new(root)" },
      );
    }).catch(() => {});
    tr.finished.finally(() => { delete root.dataset.themeTransition; });
  });

  // Live transparent ledger
  const rows = Array.from(document.querySelectorAll(".plan-row"));
  function selectPlan(key) {
    const plan = PLANS[key];
    if (!plan) return;
    rows.forEach((row) => {
      const on = row.dataset.plan === key;
      row.classList.toggle("is-selected", on);
      row.setAttribute("aria-pressed", String(on));
    });
    const upstreamFen = Math.round(Math.round(plan.usd * 100) * Math.round(USD_CNY * 100) / 100);
    const upstreamCny = upstreamFen / 100;
    const serviceCny = (plan.cny * 100 - upstreamFen) / 100;
    const upstreamPct = upstreamFen / plan.cny;
    const servicePct = 100 - upstreamPct;
    document.getElementById("ledger-title").textContent = plan.title;
    document.getElementById("bar-upstream").style.width = `${upstreamPct.toFixed(1)}%`;
    document.getElementById("bar-service").style.width = `${servicePct.toFixed(1)}%`;
    document.getElementById("ledger-upstream").textContent =
      `$${plan.usd.toFixed(2)} ≈ ¥${upstreamCny.toFixed(2)}（${upstreamPct.toFixed(1)}%）`;
    document.getElementById("ledger-service").textContent =
      `¥${serviceCny.toFixed(2)}（${servicePct.toFixed(1)}%）`;
    document.getElementById("ledger-unit").textContent = `¥${(plan.cny / plan.usd).toFixed(2)} / USD`;
  }
  rows.forEach((row) => {
    row.addEventListener("click", () => selectPlan(row.dataset.plan));
    row.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectPlan(row.dataset.plan);
      }
    });
  });
  selectPlan("pro");

  // Direct browser /v1/quota check
  const form = document.getElementById("quota-form");
  const urlInput = document.getElementById("gw-url");
  const tokenInput = document.getElementById("gw-token");
  const resultBox = document.getElementById("quota-result");
  const submitBtn = document.getElementById("quota-submit");
  function gatewayBase(value, token = "") {
    if (!value || value.length > 2048 || /[\s\\?#]/.test(value) || !/^https?:\/\//i.test(value)) {
      throw new Error("请填写 HTTPS 网关地址。");
    }
    const url = new URL(value);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.port === "0" ||
        !/^(?:\/[A-Za-z0-9_~-]+)*\/?$/.test(url.pathname) ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
      throw new Error("请填写有效的 HTTPS 网关地址。HTTP 仅可用于本机测试。");
    }
    const path = url.pathname.replace(/\/$/, "");
    if (token && (path.split("/").includes(token) || (token.length >= 8 && (value.includes(token) || url.href.includes(token))))) {
      throw new Error("网关地址不能包含订阅 Token。");
    }
    return url.origin + (path.endsWith("/v1") ? path : path + "/v1");
  }

  async function quotaData(response) {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("网关额度数据不完整。");
    let size = 0;
    let text = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return JSON.parse(text + decoder.decode());
        size += value.byteLength;
        if (size > 32_768) throw new Error("网关额度数据超过大小限制。");
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  const statusLabels = new Map([
    ["active", "有效"], ["exhausted", "额度已用完"], ["expired", "已到期"], ["revoked", "已吊销"],
  ]);
  try {
    const savedUrl = localStorage.getItem("biscuit-pass-url");
    if (savedUrl) urlInput.value = gatewayBase(savedUrl);
  } catch {
    try { localStorage.removeItem("biscuit-pass-url"); } catch {}
  }

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (submitBtn.disabled) return;
    const token = tokenInput.value.trim();
    if (!token) return;
    submitBtn.disabled = true;
    resultBox.hidden = false;
    delete resultBox.dataset.tone;
    resultBox.textContent = "正在向网关查询实时额度…";
    let error = "无法连接网关，请检查地址与网络。";
    try {
      if (!/^[!-~]{1,4096}$/.test(token)) {
        error = "请检查订阅 Token 格式。";
        return;
      }
      let base;
      try { base = gatewayBase(urlInput.value.trim() || urlInput.placeholder, token); }
      catch (problem) {
        error = problem instanceof TypeError ? "请填写有效的网关地址。" : problem.message;
        return;
      }
      const res = await fetch(base + "/quota", {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        error = res.status === 401 || res.status === 403 ? "订阅 Token 无效或无法访问此网关。" : `网关查询失败 (HTTP ${res.status})。`;
        await res.body?.cancel();
        return;
      }
      error = "网关返回的额度格式不正确。";
      const data = await quotaData(res);
      const { status, remaining_usd: remaining, used_usd: used, limit_usd: limit, expires_at: expires } = data ?? {};
      if (!statusLabels.has(status) || ![limit, used, remaining].every(value =>
        typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e9) ||
        typeof expires !== "string" || !Number.isFinite(Date.parse(expires))) return;
      const plan = typeof data.plan === "string" && data.plan.length <= 80 && !data.plan.includes(token)
        ? data.plan + " · " : "";
      try { localStorage.setItem("biscuit-pass-url", base); } catch {}
      tokenInput.value = "";
      resultBox.dataset.tone = status === "active" ? "ok" : "error";
      resultBox.textContent =
        `${plan}状态：${statusLabels.get(status)} · 剩余 $${remaining.toFixed(4)} / 总额 $${limit.toFixed(2)}（已用 $${used.toFixed(4)}） · 到期 ${new Date(expires).toISOString().slice(0, 10)}`;
      error = "";
    } catch {
      // Network and parser details may contain credentials.
    } finally {
      if (error) {
        resultBox.dataset.tone = "error";
        resultBox.textContent = error;
      }
      submitBtn.disabled = false;
    }
  });

  // Copy setup snippet
  const copyBtn = document.getElementById("copy-setup");
  copyBtn?.addEventListener("click", async () => {
    let base;
    try { base = gatewayBase(urlInput.value.trim() || urlInput.placeholder, tokenInput.value.trim()); }
    catch {
      resultBox.hidden = false;
      resultBox.dataset.tone = "error";
      resultBox.textContent = "请先填写有效的网关地址。";
      urlInput.focus();
      return;
    }
    const text = `Biscuit 接入步骤：\n1. 打开 Biscuit 按 Ctrl+K 进入「设置 → 模型与订阅 → Biscuit 订阅」\n2. 网关地址填写：${base}\n3. 粘贴你的订阅 Token（biscuit_...）并点击「读取模型与额度」`;
    try {
      await navigator.clipboard.writeText(text);
      const prev = copyBtn.textContent;
      copyBtn.textContent = "已复制指引";
      setTimeout(() => { copyBtn.textContent = prev; }, 1600);
    } catch {}
  });

  // Back to top button (same threshold as blog)
  const topBtn = document.getElementById("back-to-top");
  const syncTop = () => topBtn?.classList.toggle("is-visible", window.scrollY > 360);
  syncTop();
  window.addEventListener("scroll", syncTop, { passive: true });
  topBtn?.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: reducedMotion.matches ? "auto" : "smooth" });
  });
})();
