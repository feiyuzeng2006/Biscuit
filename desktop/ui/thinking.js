// A single control previews continuously and commits only discrete levels.
function createThinkingControl(host, sendMessage) {
  const root = host.attachShadow({ mode: "open" });
  root.append(document.getElementById("thinking-template").content.cloneNode(true));
  const $ = selector => root.querySelector(selector);
  const trigger = $(".trigger");
  const panel = $(".pop");
  const slider = $(".slider");
  const rail = $(".rail");
  const stone = $(".stone");
  const restore = $(".restore");
  const modes = [
    ["low", "日常", "轻松处理日常问题"],
    ["medium", "标准", "兼顾响应速度和推理深度"],
    ["high", "深入", "多想一步，适合分析与调试"],
    ["xhigh", "Pro", "深入推演，适合多步任务"],
  ];
  const last = modes.length - 1;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let status, model, requested, pointer, impact;
  let busy = false;
  let armed = false;
  let railWidth = 0;
  let dragFrame = 0;
  let shownIndex;

  const levels = modes.map(([, label], index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "level";
    button.textContent = label;
    button.onclick = () => commit(index);
    $(".levels").append(button);
    return button;
  });

  const selected = () => status?.enabled ? modes.findIndex(([value]) => value === status.effort) : -1;
  const canWrite = () => !!status && !busy;
  function caption() {
    if (!status) return "—";
    if (!status.enabled) return "已关闭";
    return modes[selected()]?.[1] || status.effort || "模型默认";
  }

  function paint(value, index, preview = false) {
    const fraction = value / last;
    rail.style.setProperty("--rock-x", (railWidth * fraction) + "px");
    rail.style.setProperty("--fill", index < 0 ? 0 : fraction);
    rail.style.setProperty("--wake-scale", preview ? .46 : .24);
    rail.style.setProperty("--wake-opacity", index < 0 ? 0 : .78);
    const [, label = caption(), description = "选择档位以调整下一条消息的思考强度"] = modes[index] || [];
    if (shownIndex !== index || $("#name").textContent !== label) {
      shownIndex = index;
      slider.setAttribute("aria-valuetext", label);
      $("#name").textContent = label;
      $("#desc").textContent = description;
      levels.forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)));
    }

    if (!preview || reduced.matches || document.hidden || !canWrite()) return;
    if (fraction < 0.86) armed = true;
    if (fraction >= 0.995 && armed) {
      armed = false;
      impact?.cancel();
      impact = stone.animate([
        { transform: "translateX(-2px)" }, { transform: "translateX(1px)", offset: 0.55 },
        { transform: "translateX(0)" },
      ], { duration: 140, easing: "ease-out" });
    }
  }

  function reflect() {
    const index = selected();
    slider.value = status?.enabled && status.effort === "max" ? last : Math.max(0, index);
    armed = slider.valueAsNumber / last < 0.86;
    paint(slider.valueAsNumber, index);
  }

  function cancelPreview() {
    cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    const captured = pointer;
    pointer = undefined;
    rail.removeAttribute("data-dragging");
    if (captured !== undefined && slider.hasPointerCapture(captured)) slider.releasePointerCapture(captured);
    impact?.cancel();
    reflect();
  }

  function commit(index) {
    if (!canWrite()) return;
    cancelAnimationFrame(dragFrame);
    dragFrame = 0;
    const level = modes[index][0];
    if (level !== (requested ?? (status.enabled && status.effort))) {
      if (!sendMessage({ op: "thinking_level", model, level }, error => {
        if (requested !== level) return;
        requested = undefined;
        reflect();
        reportFailure(error);
      })) { reflect(); return; }
      requested = level;
    }
    slider.value = index;
    paint(index, index);
  }

  slider.onpointerdown = event => {
    if (!canWrite() || !event.isPrimary || event.button !== 0) return;
    rail.toggleAttribute("data-dragging", true);
    pointer = event.pointerId;
    slider.setPointerCapture(pointer);
  };
  slider.oninput = () => {
    if (dragFrame) return;
    dragFrame = requestAnimationFrame(() => {
      dragFrame = 0;
      const value = slider.valueAsNumber;
      paint(value, Math.round(value), pointer !== undefined);
    });
  };
  slider.onpointerup = event => {
    if (pointer !== event.pointerId) return;
    pointer = undefined;
    rail.removeAttribute("data-dragging");
    commit(Math.round(slider.valueAsNumber));
  };
  slider.onpointercancel = slider.onlostpointercapture = event => {
    if (pointer === event.pointerId) cancelPreview();
  };
  slider.onchange = () => {
    if (pointer === undefined && !panel.hidden) commit(Math.round(slider.valueAsNumber));
  };
  slider.onkeydown = event => {
    const index = Math.round(slider.valueAsNumber);
    const targets = { ArrowRight: index + 1, ArrowUp: index + 1, PageUp: index + 1,
      ArrowLeft: index - 1, ArrowDown: index - 1, PageDown: index - 1, Home: 0, End: last };
    if (!Object.hasOwn(targets, event.key) || !canWrite()) return;
    event.preventDefault();
    commit(Math.max(0, Math.min(last, targets[event.key])));
  };

  function positionPanel() {
    if (panel.hidden) return;
    railWidth = rail.clientWidth;
    paint(slider.valueAsNumber, pointer === undefined ? shownIndex ?? selected() : Math.round(slider.valueAsNumber));
    if (host.hasAttribute("data-inline")) return;
    const anchor = host.closest(".composer");
    const box = anchor.getBoundingClientRect();
    const rect = trigger.getBoundingClientRect();
    const left = Math.min((rect.left + rect.right - panel.offsetWidth) / 2 - box.left, box.width - panel.offsetWidth);
    const room = anchor.closest(".conversation").getBoundingClientRect();
    const above = box.top - room.top - 20;
    const below = room.bottom - box.bottom - 20;
    const flip = above < panel.scrollHeight && below > above;
    panel.toggleAttribute("data-below", flip);
    panel.style.setProperty("--max-height", Math.max(40, flip ? below : above) + "px");
    panel.style.setProperty("--offset", Math.max(0, left) + "px");
  }

  function toggle(open, returnFocus = false) {
    if (open === !panel.hidden) return;
    panel.hidden = !open;
    trigger.setAttribute("aria-expanded", String(open));
    host.toggleAttribute("data-open", open);
    if (open) {
      document.dispatchEvent(new Event("feiyu:thinking"));
      positionPanel();
      (busy ? trigger : slider).focus({ preventScroll: busy });
    } else {
      cancelPreview();
      if (returnFocus) trigger.focus();
    }
  }

  function reportFailure(error) {
    $("#desc").textContent = "设置未送出：" + error.message;
  }
  panel.tabIndex = -1;
  trigger.onclick = () => toggle(panel.hidden, true);
  restore.onclick = () => {
    if (!canWrite() || requested === "default") return;
    slider.focus();
    if (sendMessage({ op: "thinking_level", model, level: "default" }, error => {
      requested = undefined;
      reflect();
      reportFailure(error);
    })) requested = "default";
  };
  window.addEventListener("resize", positionPanel);
  const resize = new ResizeObserver(positionPanel);
  resize.observe(rail);
  resize.observe(host.closest(".composer"));
  window.addEventListener("blur", () => toggle(false));
  reduced.addEventListener("change", () => impact?.cancel());
  document.addEventListener("visibilitychange", () => { if (document.hidden) toggle(false); });
  document.addEventListener("pointerdown", event => {
    if (!event.composedPath().includes(host)) toggle(false);
  });
  document.addEventListener("feiyu:close-thinking", () => toggle(false));
  root.addEventListener("focusout", event => {
    if (!root.contains(event.relatedTarget)) toggle(false);
  });
  root.addEventListener("keydown", event => {
    if (event.key === "Escape" && !panel.hidden) {
      event.stopPropagation();
      event.preventDefault();
      toggle(false, true);
    }
  });

  return function update(state = {}) {
    const next = state.ready ? state.thinking : null;
    const modelChanged = model !== state.name;
    const locked = !!state.busy || !!state.approval;
    const changed = modelChanged || status?.effort !== next?.effort
      || status?.enabled !== next?.enabled || busy !== locked;
    if (!next || modelChanged || requested === next.effort || (requested === "default" && !next.overridden))
      requested = undefined;
    model = state.name;
    status = next;
    busy = locked;
    if (changed) cancelPreview();
    trigger.disabled = !status;
    trigger.querySelector("b").textContent = caption();
    trigger.setAttribute("aria-label", "思考强度 · " + caption() + (busy ? " · 本轮结束后可调整" : ""));
    if (busy) {
      trigger.setAttribute("aria-describedby", "locked-effort");
      if (root.activeElement && root.activeElement !== trigger) trigger.focus();
    } else trigger.removeAttribute("aria-describedby");
    slider.disabled = restore.disabled = !canWrite();
    levels.forEach(button => { button.disabled = !canWrite(); });
    $(".locked").hidden = !busy;
    restore.hidden = !next?.overridden || busy;
    if (!status || modelChanged) toggle(false);
    const inline = !!state.approval;
    if (host.hasAttribute("data-inline") !== inline) {
      host.toggleAttribute("data-inline", inline);
      positionPanel();
    }
  };
}
