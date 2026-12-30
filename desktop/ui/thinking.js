// Minimal segmented effort control aligned with CodePad's compiler switcher.
function createThinkingControl(host, sendMessage) {
  const root = host.attachShadow({ mode: "open" });
  root.append(document.getElementById("thinking-template").content.cloneNode(true));
  const $ = selector => root.querySelector(selector);
  const trigger = $(".trigger");
  const panel = $(".pop");
  const restore = $(".restore");
  const modes = [
    ["low", "日常", "快速响应，轻量推理"],
    ["medium", "标准", "均衡速度与推理深度"],
    ["high", "深入", "多步分析与调试"],
    ["xhigh", "Pro", "深度推演，复杂任务"],
  ];

  let status, model, requested;
  let busy = false;

  const levels = modes.map(([, label], index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "level";
    button.textContent = label;
    button.onclick = () => commit(index);
    button.onkeydown = event => {
      const next = {
        ArrowRight: index + 1, ArrowDown: index + 1,
        ArrowLeft: index - 1, ArrowUp: index - 1,
        Home: 0, End: modes.length - 1,
      };
      if (!Object.hasOwn(next, event.key)) return;
      event.preventDefault();
      const target = Math.max(0, Math.min(modes.length - 1, next[event.key]));
      levels[target].focus();
      if (canWrite()) commit(target);
    };
    $(".levels").append(button);
    return button;
  });

  const selected = () => {
    if (!status?.enabled) return -1;
    if (status.effort === "max") return modes.length - 1;
    return modes.findIndex(([value]) => value === status.effort);
  };
  const canWrite = () => !!status && !busy;

  function caption() {
    if (!status) return "—";
    if (!status.enabled) return "关";
    return modes[selected()]?.[1] || status.effort || "默认";
  }

  function paint() {
    const index = selected();
    const label = modes[index]?.[1] || caption();
    const description = modes[index]?.[2] || "选择下一条消息的推理强度";
    $("#name").textContent = label;
    $("#desc").textContent = description;
    levels.forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)));
  }

  function commit(index) {
    if (!canWrite()) return;
    const level = modes[index][0];
    if (level !== (requested ?? (status.enabled && status.effort))) {
      if (!sendMessage({ op: "thinking_level", model, level }, error => {
        if (requested !== level) return;
        requested = undefined;
        paint();
        $("#desc").textContent = "设置未送出：" + error.message;
      })) { paint(); return; }
      requested = level;
    }
    const [, label, description] = modes[index];
    $("#name").textContent = label;
    $("#desc").textContent = description;
    trigger.querySelector("b").textContent = label;
    levels.forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)));
  }

  function positionPanel() {
    if (panel.hidden || host.hasAttribute("data-inline")) return;
    const anchor = host.closest(".composer");
    const box = anchor.getBoundingClientRect();
    const rect = trigger.getBoundingClientRect();
    const left = Math.min((rect.left + rect.right - panel.offsetWidth) / 2 - box.left, box.width - panel.offsetWidth);
    const room = anchor.closest(".conversation").getBoundingClientRect();
    const above = box.top - room.top - 16;
    const below = room.bottom - box.bottom - 16;
    const flip = above < panel.scrollHeight && below > above;
    panel.toggleAttribute("data-below", flip);
    panel.style.setProperty("--offset", Math.max(0, left) + "px");
  }

  function toggle(open, returnFocus = false) {
    if (open === !panel.hidden) return;
    panel.hidden = !open;
    trigger.setAttribute("aria-expanded", String(open));
    host.toggleAttribute("data-open", open);
    if (open) {
      document.dispatchEvent(new Event("feiyu:thinking"));
      paint();
      positionPanel();
      const target = busy ? trigger : (levels[Math.max(0, selected())] || levels[0]);
      target.focus({ preventScroll: busy });
    } else if (returnFocus) {
      trigger.focus();
    }
  }

  panel.tabIndex = -1;
  trigger.onclick = () => toggle(panel.hidden, true);
  restore.onclick = () => {
    if (!canWrite() || requested === "default") return;
    levels[0].focus();
    if (sendMessage({ op: "thinking_level", model, level: "default" }, error => {
      requested = undefined;
      paint();
      $("#desc").textContent = "设置未送出：" + error.message;
    })) requested = "default";
  };

  window.addEventListener("resize", positionPanel);
  window.addEventListener("blur", () => toggle(false));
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
    if (!next || modelChanged || requested === next.effort || (requested === "default" && !next.overridden))
      requested = undefined;
    model = state.name;
    status = next;
    busy = locked;
    trigger.disabled = !status;
    const current = caption();
    trigger.querySelector("b").textContent = current;
    trigger.setAttribute("aria-label", current + " · 思考强度" + (busy ? " · 本轮结束后可调整" : ""));
    if (busy) {
      trigger.setAttribute("aria-describedby", "locked-effort");
      if (root.activeElement && root.activeElement !== trigger) trigger.focus();
    } else {
      trigger.removeAttribute("aria-describedby");
    }
    restore.disabled = !canWrite();
    levels.forEach(button => { button.disabled = !canWrite(); });
    $(".locked").hidden = !busy;
    restore.hidden = !next?.overridden || busy;
    paint();
    if (!status || modelChanged) toggle(false);
    const inline = !!state.approval;
    if (host.hasAttribute("data-inline") !== inline) {
      host.toggleAttribute("data-inline", inline);
      positionPanel();
    }
  };
}
