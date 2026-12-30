// Critically damped spring highlight (ported from Feiyu's blog Fluid Functionalism)
// and circular View Transition theme switch.
(() => {
  "use strict";
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

  function springMotion(draw) {
    const omega = (2 * Math.PI) / 145;
    let position = [];
    let velocity = [];
    let target = [];
    let updated = 0;
    let frame = 0;

    function advance(now) {
      const elapsed = Math.max(0, now - updated);
      const decay = Math.exp(-omega * elapsed);
      position = position.map((value, i) => {
        const offset = value - target[i];
        const carry = velocity[i] + omega * offset;
        const distance = offset + carry * elapsed;
        if (offset * distance <= 0) {
          velocity[i] = 0;
          return target[i];
        }
        velocity[i] = (carry - omega * distance) * decay;
        return target[i] + distance * decay;
      });
      updated = now;
    }

    function stop() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    }

    function jump(dest) {
      stop();
      target = position = dest;
      velocity = dest.map(() => 0);
      draw(position);
    }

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

    function move(dest, snap) {
      if (snap || !position.length || reducedMotion.matches) {
        jump(dest);
        return;
      }
      if (dest.every((v, i) => v === target[i])) return;
      target = dest;
      updated = performance.now();
      if (!frame) frame = requestAnimationFrame(tick);
    }

    return { move, stop };
  }

  class FluidHover {
    constructor(root) {
      this.root = root;
      this.axis = root.getAttribute("data-fluid") || "y";
      this.itemSel = root.getAttribute("data-fluid-items") || null;
      this.items = [];
      this.rects = [];
      this.active = -1;
      this.pointerIndex = -1;

      const hl = document.createElement(root.matches("ul, ol") ? "li" : "span");
      hl.className = "fh";
      hl.setAttribute("aria-hidden", "true");
      root.appendChild(hl);
      this.hl = hl;

      const geometry = hl.animate([], { duration: 1, fill: "both" });
      geometry.pause();
      geometry.currentTime = 0;
      this.motion = springMotion((box) => {
        geometry.effect.setKeyframes([{
          offset: 0,
          transform: `translate(${box[0]}px, ${box[1]}px)`,
          width: `${Math.max(0, box[2])}px`,
          height: `${Math.max(0, box[3])}px`,
        }]);
      });
      root.fluidHover = this;

      root.addEventListener("pointermove", (e) => {
        if (e.pointerType !== "mouse") return;
        this.pointerIndex = this.indexOf(e.target);
        this.set(this.pointerIndex < 0 ? this.focusedIndex() : this.pointerIndex);
      });
      root.addEventListener("pointerleave", (e) => {
        if (e.pointerType !== "mouse") return;
        this.pointerIndex = -1;
        this.set(this.focusedIndex());
      });
      root.addEventListener("focusin", () => {
        const i = this.focusedIndex();
        if (i >= 0) this.set(i);
      });
      root.addEventListener("focusout", () => {
        setTimeout(() => {
          const i = this.focusedIndex();
          if (i < 0) this.set(this.pointerIndex);
        }, 0);
      });
      if (window.ResizeObserver) {
        new ResizeObserver(() => this.measure(true)).observe(root);
      }
      if (document.fonts) {
        document.fonts.ready.then(() => this.measure(true));
      }
      this.refresh();
    }

    focusedIndex() {
      const el = document.activeElement;
      return el && this.root.contains(el) && el.matches(":focus-visible") ? this.indexOf(el) : -1;
    }

    refresh() {
      const root = this.root;
      if (this.hl.parentNode !== root) root.appendChild(this.hl);
      const raw = this.itemSel ? root.querySelectorAll(this.itemSel) : root.children;
      this.items = Array.from(raw).filter((el) =>
        !el.hidden && !el.classList.contains("fh") && !el.classList.contains("bar__sep")
        && getComputedStyle(el).display !== "none"
      );
      this.active = -1;
      this.pointerIndex = -1;
      this.hl.classList.remove("shown");
      this.motion.move([0, 0, 0, 0], true);
      this.rects = null;
    }

    measure(snap) {
      const root = this.root;
      this.rects = this.items.map((el) => {
        let x = 0;
        let y = 0;
        let n = el;
        while (n && n !== root) {
          x += n.offsetLeft;
          y += n.offsetTop;
          n = n.offsetParent;
        }
        return { x, y, w: el.offsetWidth, h: el.offsetHeight };
      });
      if (this.active >= 0) this.place(this.rects[this.active], snap);
    }

    indexOf(target) {
      if (!target) return -1;
      for (let i = 0; i < this.items.length; i++) {
        if (this.items[i].contains(target)) return i;
      }
      return -1;
    }

    place(r, snap) {
      if (r) this.motion.move([r.x, r.y, r.w, r.h], snap);
    }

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
      this.place(this.rects[i], prev < 0);
      this.hl.classList.add("shown");
    }
  }

  window.FluidHover = FluidHover;
  window.initFluidHover = (scope = document) => {
    scope.querySelectorAll("[data-fluid]").forEach((el) => {
      if (!el.fluidHover) new FluidHover(el);
      else el.fluidHover.refresh();
    });
  };

  window.switchThemeWithRipple = (originButton, applyFn) => {
    const root = document.documentElement;
    root.dataset.themeAnimated = "";
    if (reducedMotion.matches || !originButton || typeof document.startViewTransition !== "function") {
      applyFn();
      return;
    }
    const rect = originButton.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    root.dataset.themeTransition = "";
    const transition = document.startViewTransition(() => applyFn());
    transition.ready
      .then(() => {
        root.animate(
          { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
          { duration: 340, easing: "cubic-bezier(0.22, 1, 0.36, 1)", pseudoElement: "::view-transition-new(root)" },
        );
      })
      .catch(() => {});
    transition.finished.finally(() => {
      delete root.dataset.themeTransition;
    });
  };
})();
