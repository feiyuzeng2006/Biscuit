// Shared interactions for biscuit.feiyuz123.com (Download + Biscuit Pass)
(() => {
  "use strict";
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const PASS_API = "https://api.feiyuz123.com/v1";
  const FX_ENDPOINT = PASS_API + "/fx";
  let usdCny = 6.68;
  let fxDate = "";
  let fxLive = false;
  let activePlanKey = "pro";

  const PLANS = {
    starter: { tier: "Starter", title: "轻量档 · Starter（$2.90 / 30 天）费用构成", priceUsd: 2.9, usd: 2 },
    pro:     { tier: "Pro",     title: "主力档 · Pro（$7.40 / 30 天）费用构成",     priceUsd: 7.4, usd: 5.3 },
    max:     { tier: "Max",     title: "重度档 · Max（$15.00 / 30 天）费用构成",    priceUsd: 15,  usd: 11 },
  };

  // Critically damped spring (same math as Feiyu Z's blog)
  function springMotion(draw) {
    const omega = (2 * Math.PI) / 150;
    let position = [], velocity = [], target = [], updated = 0, frame = 0;
    function advance(now) {
      const elapsed = Math.max(0, now - updated);
      const decay = Math.exp(-omega * elapsed);
      position = position.map((v, i) => {
        const offset = v - target[i];
        const carry = velocity[i] + omega * offset;
        const dist = offset + carry * elapsed;
        if (offset * dist <= 0) { velocity[i] = 0; return target[i]; }
        velocity[i] = (carry - omega * dist) * decay;
        return target[i] + dist * decay;
      });
      updated = now;
    }
    function stop() { if (frame) cancelAnimationFrame(frame); frame = 0; }
    function jump(dest) { stop(); target = position = dest; velocity = dest.map(() => 0); draw(position); }
    function tick() {
      advance(performance.now());
      if (reducedMotion.matches || position.every((v, i) => Math.abs(v - target[i]) < 0.25 && Math.abs(velocity[i]) < 0.01)) {
        jump(target); return;
      }
      draw(position);
      frame = requestAnimationFrame(tick);
    }
    return {
      move(dest, snap) {
        if (snap || !position.length || reducedMotion.matches) return jump(dest);
        if (dest.every((v, i) => v === target[i])) return;
        target = dest; updated = performance.now();
        if (!frame) frame = requestAnimationFrame(tick);
      },
      stop,
    };
  }

  class FluidHover {
    constructor(root) {
      this.root = root;
      this.itemSel = root.getAttribute("data-fluid-items") || null;
      this.items = []; this.rects = []; this.active = -1;
      const hl = document.createElement(root.matches("ul, ol") ? "li" : "span");
      hl.className = "fh"; hl.setAttribute("aria-hidden", "true");
      root.appendChild(hl); this.hl = hl;
      const geom = hl.animate([], { duration: 1, fill: "both" });
      geom.pause(); geom.currentTime = 0;
      this.motion = springMotion((box) => {
        geom.effect.setKeyframes([{
          offset: 0,
          transform: `translate(${box[0]}px, ${box[1]}px)`,
          width: `${Math.max(0, box[2])}px`,
          height: `${Math.max(0, box[3])}px`,
        }]);
      });
      root.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") this.set(this.indexOf(e.target)); });
      root.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") this.set(-1); });
      if (window.ResizeObserver) new ResizeObserver(() => this.measure(true)).observe(root);
      this.refresh();
    }
    refresh() {
      const raw = this.itemSel ? this.root.querySelectorAll(this.itemSel) : this.root.children;
      this.items = Array.from(raw).filter((el) => !el.hidden && !el.classList.contains("fh"));
      this.rects = null; this.set(-1);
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
      const prev = this.active; this.active = i;
      if (i < 0 || !this.rects?.[i]) { this.motion.stop(); this.hl.classList.remove("shown"); return; }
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
      try { localStorage.setItem("biscuit-site-theme", next); } catch {}
    };
    root.dataset.themeAnimated = "";
    if (reducedMotion.matches || typeof document.startViewTransition !== "function") { apply(); return; }
    const rect = themeBtn.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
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

  // Back to top
  const topBtn = document.getElementById("back-to-top");
  const syncTop = () => topBtn?.classList.toggle("is-visible", window.scrollY > 360);
  syncTop();
  window.addEventListener("scroll", syncTop, { passive: true });
  topBtn?.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: reducedMotion.matches ? "auto" : "smooth" });
  });

  // Download page interactions
  const osTabs = Array.from(document.querySelectorAll("[data-os]"));
  if (osTabs.length) {
    const NOTES = {
      linux: "x86_64 · 免 sudo · 自动校验 SHA-256",
      mac: "Apple Silicon / Intel · .dmg",
      win: "Windows 10/11 x64 · .exe",
    };
    const panels = Array.from(document.querySelectorAll("[data-panel]"));
    const osNote = document.getElementById("os-note");
    function setOs(os) {
      osTabs.forEach((t) => t.setAttribute("aria-pressed", String(t.dataset.os === os)));
      panels.forEach((p) => { p.hidden = p.dataset.panel !== os; });
      if (osNote) osNote.textContent = NOTES[os] || "";
    }
    osTabs.forEach((t) => t.addEventListener("click", () => setOs(t.dataset.os)));
    const ua = navigator.userAgent || "";
    if (/Mac OS X|Macintosh/i.test(ua)) setOs("mac");
    else if (/Windows/i.test(ua)) setOs("win");

    const mirrorChk = document.getElementById("mirror-chk");
    const cmdEl = document.getElementById("linux-cmd");
    const copyCmd = document.getElementById("copy-cmd");
    const BASE_CMD = "curl -fsSL https://raw.githubusercontent.com/feiyuzeng2006/Biscuit/main/get.sh | bash";
    const MIRROR_CMD = "curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/feiyuzeng2006/Biscuit/main/get.sh | BISCUIT_UPDATE_MIRROR=gh-proxy bash";
    mirrorChk?.addEventListener("change", () => {
      if (cmdEl) cmdEl.textContent = mirrorChk.checked ? MIRROR_CMD : BASE_CMD;
    });
    function copyText(btn, text) {
      navigator.clipboard?.writeText(text).catch(() => {});
      const prev = btn.textContent;
      btn.textContent = "已复制";
      setTimeout(() => { btn.textContent = prev; }, 1400);
    }
    copyCmd?.addEventListener("click", () => copyText(copyCmd, cmdEl?.textContent || BASE_CMD));
    document.querySelectorAll("[data-copy-text]").forEach((btn) => {
      btn.addEventListener("click", () => copyText(btn, btn.dataset.copyText || ""));
    });
    const mirror = "https://dl.feiyuz123.com";
    fetch(mirror + "/latest/manifest.json", {
      credentials: "omit", redirect: "error", signal: AbortSignal.timeout(4500),
    }).then(res => res.ok ? quotaData(res) : null).then(manifest => {
      if (!manifest || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(manifest.version) ||
          !Array.isArray(manifest.assets)) return;
      const versionPath = mirror + "/v" + manifest.version + "/";
      document.querySelectorAll("[data-download]").forEach(link => {
        const asset = manifest.assets.find(item => typeof item?.filename === "string" &&
          /^[A-Za-z0-9_.() -]{1,200}$/.test(item.filename) && !item.filename.includes("..") &&
          item.filename.toLowerCase().endsWith("." + link.dataset.download) &&
          /^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.size) && item.size > 0);
        if (asset) {
          link.href = versionPath + encodeURIComponent(asset.filename);
          link.title = "通过 dl.feiyuz123.com 下载 " + asset.filename;
        }
      });
    }).catch(() => {});
  }

  // Pass page: 3D White / Blue / Black-Gold card + synced transparent ledger + hardened /v1/quota
  const frame = document.getElementById("pass-frame");
  const stage = document.getElementById("card-stage");
  const tilt = document.getElementById("card-tilt");
  const flipper = stage?.querySelector(".card-flipper");
  const cardTierBtns = Array.from(document.querySelectorAll("[data-card-tier]"));
  const rows = Array.from(document.querySelectorAll(".plan-row"));

  if (stage) {
    const checkout = document.getElementById("pass-checkout");
    const buy = document.getElementById("pass-buy");
    const payLink = document.getElementById("pass-pay-link");
    const cancel = document.getElementById("pass-cancel");
    const checkoutStatus = document.getElementById("pass-checkout-status");
    const reveal = document.getElementById("pass-reveal");
    const revealCard = document.getElementById("pass-reveal-card");
    const copy = document.getElementById("pass-copy");
    const pendingKey = "biscuit-pass-pending-order";
    let offer, task, revealToken;
    let checkoutMessage = "";
    let pageActive = true;
    let enterTimer = 0;
    function finishEnter() {
      if (enterTimer) { clearTimeout(enterTimer); enterTimer = 0; }
      frame?.classList.remove("is-entering");
    }
    function armEnterCleanup() {
      if (enterTimer) clearTimeout(enterTimer);
      enterTimer = setTimeout(finishEnter, 1450);
    }
    flipper?.addEventListener("animationend", (e) => { if (e.animationName === "card-turn-in") finishEnter(); });
    if (frame?.classList.contains("is-entering")) armEnterCleanup();

    function replayCard() {
      stage.dataset.flipped = "false";
      stage.setAttribute("aria-pressed", "false");
      finishEnter();
      void frame?.offsetWidth;
      frame?.classList.add("is-entering");
      armEnterCleanup();
    }

    function selectPlan(key, animateCard = false) {
      const plan = PLANS[key];
      if (!plan) return;
      activePlanKey = key;
      stage.dataset.tier = key;
      cardTierBtns.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.cardTier === key)));
      rows.forEach((row) => {
        const on = row.dataset.plan === key;
        row.classList.toggle("is-selected", on);
        row.setAttribute("aria-pressed", String(on));
      });
      document.getElementById("p-tier").textContent = plan.tier;
      document.getElementById("p-quota").textContent = `$${plan.usd.toFixed(2)}`;
      document.getElementById("p-sub").textContent = `$${plan.priceUsd.toFixed(2)} 实付 / 30 天`;

      const priceCny = plan.priceUsd * usdCny;
      const upstreamCny = plan.usd * usdCny;
      const serviceUsd = Math.max(0, plan.priceUsd - plan.usd);
      const serviceCny = serviceUsd * usdCny;
      const upstreamPct = Math.min(99, (plan.usd / plan.priceUsd) * 100);
      const servicePct = Math.max(1, 100 - upstreamPct);
      const rateEl = document.getElementById("ledger-rate");
      if (rateEl) {
        rateEl.textContent = fxLive
          ? `实时汇率 1 USD = ¥${usdCny.toFixed(4)}${fxDate ? `（${fxDate}）` : ""}`
          : `参考汇率 1 USD ≈ ¥${usdCny.toFixed(2)}`;
      }
      document.getElementById("ledger-title").textContent = plan.title;
      document.getElementById("bar-upstream").style.width = `${upstreamPct.toFixed(1)}%`;
      document.getElementById("bar-service").style.width = `${servicePct.toFixed(1)}%`;
      document.getElementById("ledger-upstream").textContent =
        `$${plan.usd.toFixed(2)} ≈ ¥${upstreamCny.toFixed(2)}（${upstreamPct.toFixed(1)}%）`;
      document.getElementById("ledger-service").textContent =
        `$${serviceUsd.toFixed(2)} ≈ ¥${serviceCny.toFixed(2)}（${servicePct.toFixed(1)}%）`;
      document.getElementById("ledger-unit").textContent =
        `$${plan.priceUsd.toFixed(2)} ≈ ¥${priceCny.toFixed(2)}（支持支付宝）`;
      if (animateCard) replayCard();
      updateBuy();
    }

    async function checkoutRequest(path, body, signal) {
      const res = await fetch(PASS_API + path, {
        method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
        headers: body ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
        redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(14_000)]) : AbortSignal.timeout(6500),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw Object.assign(new Error("暂时无法连接 Biscuit 支付网关。"), { status: res.status });
      }
      return quotaData(res);
    }

    function updateBuy() {
      if (!checkout || !buy) return;
      checkout.hidden = !task && !checkoutMessage && offer?.checkout_enabled !== true;
      const available = offer?.plans?.some(plan => plan.plan_key === activePlanKey && plan.checkout_available !== false);
      buy.disabled = !!task || !available;
      if (!task) checkoutStatus.textContent = checkoutMessage ||
        (offer?.checkout_enabled && !available ? "此套餐尚未开通在线支付。" : "");
    }

    function endCheckout(message = "") {
      if (task) {
        task.controller.abort();
        clearTimeout(task.timer);
        clearTimeout(task.expiryTimer);
        task = undefined;
      }
      cancel.hidden = true;
      payLink.hidden = true;
      payLink.removeAttribute("href");
      checkoutMessage = message;
      updateBuy();
    }

    function pendingOrder(data) {
      if (!data || typeof data !== "object") return;
      const { order_id, claim_secret, plan_key, provider, checkout_url, expires_at } = data;
      const expires = typeof expires_at === "string" ? Date.parse(expires_at) : NaN;
      if (typeof plan_key !== "string" || !Object.hasOwn(PLANS, plan_key) ||
          typeof order_id !== "string" || order_id.length !== 36 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(order_id) ||
          typeof claim_secret !== "string" || claim_secret.length !== 64 || !/^[a-f0-9]{64}$/.test(claim_secret) ||
          !Number.isFinite(expires) || expires <= Date.now() ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(expires_at) ||
          typeof checkout_url !== "string" || checkout_url.length > 8192 || /[\s\\\x00-\x1f\x7f]/.test(checkout_url)) return;
      const hosts = provider === "afdian" ? ["afdian.com"] :
        provider === "creem" ? ["creem.io", "www.creem.io", "checkout.creem.io"] : [];
      const authority = /^https:\/\/([^/?#]+)/.exec(checkout_url)?.[1];
      if (!hosts.includes(authority)) return;
      const decoded = decodeURIComponent(checkout_url).toLowerCase();
      if (decoded.includes(claim_secret) || decoded.includes("claim_secret") || /biscuit_[a-f0-9]{64}/.test(decoded)) return;
      return { order_id, claim_secret, plan_key, provider, checkout_url, expires_at };
    }

    function clearPending(raw) {
      try {
        if (typeof raw === "string" && localStorage.getItem(pendingKey) === raw) localStorage.removeItem(pendingKey);
      } catch { /* Storage may be unavailable. */ }
    }

    function readPending() {
      let raw;
      try {
        raw = localStorage.getItem(pendingKey);
        if (raw === null) return;
        const data = JSON.parse(raw);
        const order = pendingOrder(data);
        if (order && Object.keys(data).length === Object.keys(order).length) return { order, raw };
      } catch { /* Remove malformed data below. */ }
      clearPending(raw);
    }

    function pollOrder(current, message) {
      const { order, controller, raw } = current;
      const { signal } = controller;
      const expires = Date.parse(order.expires_at);
      const complete = (message) => { clearPending(raw); endCheckout(message); };
      const expire = () => complete("付款订单已过期，请重新发起订阅。");
      cancel.hidden = false;
      payLink.href = order.checkout_url;
      payLink.hidden = false;
      checkoutStatus.textContent = message;
      function scheduleExpiry() {
        const remaining = expires - Date.now();
        if (remaining <= 0) return expire();
        current.expiryTimer = setTimeout(scheduleExpiry, Math.min(2_147_483_647, remaining));
      }
      scheduleExpiry();

      const check = async () => {
        if (signal.aborted) return;
        if (Date.now() >= expires) return expire();
        if (raw && readPending()?.raw !== raw) return endCheckout();
        let result, terminal;
        try {
          result = await checkoutRequest("/orders/claim", {
            order_id: order.order_id, claim_secret: order.claim_secret,
          }, signal);
        } catch (error) {
          terminal = error.status >= 400 && error.status < 500 && ![408, 425, 429].includes(error.status);
        }
        if (signal.aborted) return;
        if (result?.status === "claimed" && typeof result.token === "string" &&
            result.token.length === 72 && /^biscuit_[a-f0-9]{64}$/.test(result.token)) {
          complete();
          showPass(order.plan_key, Number.isFinite(result.limit_usd) ? result.limit_usd : PLANS[order.plan_key].usd, result.token);
          return;
        }
        if (Date.now() >= expires) return expire();
        if (raw && readPending()?.raw !== raw) return endCheckout();
        if (result?.status === "claimed") return complete(result.token ?
          "兑换码格式不正确，请联系管理员。" : "此订单的兑换码已领取。");
        if (result?.status === "expired") return expire();
        if (terminal) return complete("没有找到付款订单，或领取凭据无效。");
        checkoutStatus.textContent = result?.status === "pending" ? "等待付款确认…" : "正在重试确认付款…";
        current.timer = setTimeout(current.poll, 3000);
      };
      current.poll = () => {
        clearTimeout(current.timer);
        current.timer = 0;
        // Let the winning tab remove the order before another tab sends a claim.
        if (raw && navigator.locks) navigator.locks.request(pendingKey, { signal }, check).catch(() => {});
        else void check();
      };
      current.poll();
    }

    function resumeCheckout() {
      if (!pageActive) return;
      const pending = readPending();
      if (task) {
        if (!task.raw || task.raw === pending?.raw) return;
        endCheckout();
      }
      if (!pending || reveal.open) return;
      task = { ...pending, controller: new AbortController() };
      selectPlan(pending.order.plan_key);
      pollOrder(task, "正在确认上次付款订单…");
    }

    function showPass(planKey, amount, token) {
      const plan = PLANS[planKey];
      const card = stage.cloneNode(true);
      for (const element of [card, ...card.querySelectorAll("[id]")]) element.removeAttribute("id");
      card.removeAttribute("aria-describedby");
      card.dataset.tier = planKey;
      card.dataset.flipped = "false";
      card.setAttribute("aria-pressed", "false");
      card.querySelector(".card-tilt").removeAttribute("style");
      card.removeAttribute("style");
      card.querySelector(".pass-tier").textContent = plan.tier;
      card.querySelector(".pass-quota").textContent = "$" + amount.toFixed(2);
      card.querySelector(".pass-price-note").textContent = `$${plan.priceUsd.toFixed(2)} 实付 / 30 天`;
      const turn = card.querySelector(".card-flipper");
      const finish = () => revealCard.classList.remove("is-entering");
      const flip = () => {
        finish();
        void turn.offsetWidth;
        const flipped = card.dataset.flipped !== "true";
        card.dataset.flipped = String(flipped);
        card.setAttribute("aria-pressed", String(flipped));
      };
      turn.addEventListener("animationend", event => { if (event.animationName === "card-turn-in") finish(); });
      card.addEventListener("click", flip);
      card.addEventListener("keydown", event => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); flip(); }
      });
      revealToken = token;
      copy.textContent = "复制备份兑换码";
      revealCard.replaceChildren(card);
      revealCard.classList.add("is-entering");
      reveal.showModal();
    }

    if (buy) {
      checkoutRequest("/plans").then(data => {
        if (Array.isArray(data?.plans)) { offer = data; updateBuy(); }
      }).catch(() => {});
      cancel.addEventListener("click", () => { clearPending(task?.raw); endCheckout(); });
      window.addEventListener("pagehide", () => { pageActive = false; endCheckout(); });
      window.addEventListener("pageshow", () => { pageActive = true; resumeCheckout(); });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") return;
        resumeCheckout();
        if (task?.timer) task.poll();
      });
      window.addEventListener("storage", event => {
        if (event.storageArea === localStorage && (event.key === pendingKey || event.key === null)) resumeCheckout();
      });
      copy.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(revealToken); copy.textContent = "已复制"; }
        catch { copy.textContent = "复制失败，请重试"; }
      });
      document.getElementById("pass-start").addEventListener("click", () => reveal.close());
      reveal.addEventListener("close", () => { revealToken = undefined; revealCard.replaceChildren(); });
      buy.addEventListener("click", async () => {
        resumeCheckout();
        if (task || buy.disabled) return;
        const planKey = activePlanKey;
        const popup = window.open("", "_blank");
        if (popup) popup.opener = null;
        const controller = new AbortController();
        const current = { controller, timer: 0 };
        task = current;
        updateBuy();
        cancel.hidden = false;
        checkoutStatus.textContent = "正在打开付款页面…";
        try {
          const order = pendingOrder(await checkoutRequest("/orders", { plan_key: planKey }, controller.signal));
          if (controller.signal.aborted) { popup?.close(); return; }
          if (order?.plan_key !== planKey) throw new Error();
          const raw = JSON.stringify(order);
          try { localStorage.setItem(pendingKey, raw); current.raw = raw; } catch { /* Continue in this tab. */ }
          current.order = order;
          try { if (popup && !popup.closed) popup.location.replace(order.checkout_url); } catch { popup?.close(); }
          pollOrder(current, "等待付款确认…");
        } catch {
          popup?.close();
          if (!controller.signal.aborted) endCheckout("暂时无法打开付款页面，请稍后重试。");
        }
      });
    }

    // Fetch real-time USD/CNY rate via our gateway (no proxy needed in mainland China)
    fetch(FX_ENDPOINT, {
      headers: { Accept: "application/json" },
      credentials: "omit", referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(6_000),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const rate = Number(data?.rate);
        if (Number.isFinite(rate) && rate > 3 && rate < 15) {
          usdCny = rate;
          fxDate = typeof data.date === "string" ? data.date : "";
          fxLive = Boolean(data.live);
          selectPlan(activePlanKey, false);
        }
      })
      .catch(() => {});

    function flipCard() {
      if (frame?.classList.contains("is-entering")) {
        finishEnter();
        // Force style flush so CSS transition animates smoothly from rotateY(0deg) on first click
        void flipper?.offsetWidth;
      }
      const next = stage.dataset.flipped !== "true";
      stage.dataset.flipped = String(next);
      stage.setAttribute("aria-pressed", String(next));
    }

    cardTierBtns.forEach((b) => b.addEventListener("click", () => selectPlan(b.dataset.cardTier, true)));
    rows.forEach((row) => {
      row.addEventListener("click", () => selectPlan(row.dataset.plan, false));
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectPlan(row.dataset.plan, false); }
      });
    });
    stage.addEventListener("click", flipCard);
    stage.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flipCard(); }
    });

    stage.addEventListener("pointermove", (e) => {
      if (reducedMotion.matches || e.pointerType !== "mouse") return;
      const r = stage.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width;
      const py = (e.clientY - r.top) / r.height;
      tilt.style.setProperty("--rx", `${((0.5 - py) * 11).toFixed(2)}deg`);
      tilt.style.setProperty("--ry", `${((px - 0.5) * 13).toFixed(2)}deg`);
      stage.style.setProperty("--gx", `${(px * 100).toFixed(1)}%`);
      stage.style.setProperty("--gy", `${(py * 100).toFixed(1)}%`);
      stage.style.setProperty("--tx", `${((px - 0.5) * 4).toFixed(2)}px`);
      stage.style.setProperty("--ty", `${((py - 0.5) * 3).toFixed(2)}px`);
      stage.style.setProperty("--wx", `${((0.5 - px) * 8).toFixed(2)}px`);
      stage.style.setProperty("--wy", `${((0.5 - py) * 6).toFixed(2)}px`);
    });
    stage.addEventListener("pointerleave", () => {
      tilt.style.setProperty("--rx", "3deg");
      tilt.style.setProperty("--ry", "-4deg");
      stage.style.setProperty("--gx", "26%");
      stage.style.setProperty("--gy", "18%");
      stage.style.setProperty("--tx", "0px");
      stage.style.setProperty("--ty", "0px");
      stage.style.setProperty("--wx", "0px");
      stage.style.setProperty("--wy", "0px");
    });

    selectPlan("pro", false);
    if (buy) resumeCheckout();
  }

  // Hardened /v1/quota browser check (never stores token in localStorage)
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
    let size = 0, text = "";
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

  if (form && urlInput && tokenInput && resultBox && submitBtn) {
    const statusLabels = new Map([
      ["active", "有效"], ["exhausted", "额度已用完"], ["expired", "已到期"], ["revoked", "已吊销"],
    ]);
    try {
      const savedUrl = localStorage.getItem("biscuit-pass-url");
      if (savedUrl) urlInput.value = gatewayBase(savedUrl);
    } catch {
      try { localStorage.removeItem("biscuit-pass-url"); } catch {}
    }

    form.addEventListener("submit", async (e) => {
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
        if (!/^[!-~]{1,4096}$/.test(token)) { error = "请检查订阅 Token 格式。"; return; }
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
        if (!statusLabels.has(status) || ![limit, used, remaining].every((v) =>
          typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e9) ||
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
      } finally {
        if (error) { resultBox.dataset.tone = "error"; resultBox.textContent = error; }
        submitBtn.disabled = false;
      }
    });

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
  }
})();
