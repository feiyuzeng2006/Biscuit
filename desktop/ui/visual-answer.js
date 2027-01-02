"use strict";

function createVisualAnswers(writeDraft) {
  const characters = new TextEncoder();
  const tokens = ["bg", "raised", "sidebar", "text", "soft", "muted", "line", "edge", "accent", "on",
    "blue", "ok", "alert", "font-sans", "font-mono"].map(key => "--" + key);
  const closedTags = new Set(("script style link meta base iframe frame frameset object embed portal fencedframe form template " +
    "audio video source track picture foreignobject animate animatemotion animatetransform set").split(" "));
  const urlAttrs = new Set(("href src xlink:href srcset imagesrcset action formaction ping poster data background cite manifest " +
    "longdesc profile codebase archive usemap itemtype itemid attribution-src").split(" "));
  const cssAttrs = new Set("style fill stroke filter clip-path mask cursor marker marker-start marker-mid marker-end".split(" "));
  const controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
  const dataImage = /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[a-z0-9+/]+={0,2}$/i;
  const blockTypes = new Set(["metrics", "chart", "controls", "diagram", "compare", "checklist", "callout", "actions"]);
  const cards = new Set();
  let mode = "auto";
  let pendingSkeleton = null;

  function text(value, max) {
    return typeof value === "string" && value.length <= max && value.isWellFormed()
      && !controls.test(value) && characters.encode(value).length <= max ? value.trim() : null;
  }

  function safeBlocks(blocks) {
    if (!Array.isArray(blocks) || !blocks.length || blocks.length > 12) return false;
    for (const block of blocks) {
      if (!block || typeof block !== "object" || Array.isArray(block) || !blockTypes.has(block.type)) return false;
    }
    try {
      const encoded = JSON.stringify(blocks);
      return !controls.test(encoded) && characters.encode(encoded).length <= 49152;
    } catch { return false; }
  }

  function safeCSS(value) {
    const stripped = value.replace(/\/\*[\s\S]*?\*\//g, "").replace(/url\s*\(\s*(['"]?)#[\w.:-]+\1\s*\)/gi, "");
    return !/(?:url|(?:-webkit-)?image-set)\s*\(|@import\b|\\/i.test(stripped);
  }

  function safeMarkup(html) {
    // The template keeps markup inert during validation, including image loads.
    const template = document.createElement("template");
    template.innerHTML = html;
    for (const element of template.content.querySelectorAll("*")) {
      const tag = element.localName.toLowerCase();
      if (closedTags.has(tag)) return false;
      for (const attribute of element.attributes) {
        const name = attribute.name.toLowerCase();
        if (name.startsWith("on") || ["srcdoc", "autofocus", "is"].includes(name)) return false;
        if (cssAttrs.has(name) && !safeCSS(attribute.value)) return false;
        if (urlAttrs.has(name)) {
          const value = attribute.value.trim();
          const fragment = ["href", "xlink:href"].includes(name) && /^#[\w.:-]*$/.test(value);
          const image = ["img", "image"].includes(tag) && ["src", "href", "xlink:href"].includes(name) && dataImage.test(value);
          if (!fragment && !image) return false;
        }
      }
    }
    return true;
  }

  function read(answer) {
    const title = text(answer?.title, 240);
    const summary = text(answer?.summary, 2400);
    const plain = { title: title || "视觉回答", summary: summary || "无法显示这个视觉回答。" };
    if (!title || !summary) return plain;
    const subtitle = answer?.subtitle ? text(answer.subtitle, 320) : "";
    if (subtitle === null) return plain;
    if (typeof answer?.openui_lang === "string" && answer.openui_lang.trim()) {
      const code = text(answer.openui_lang, 32768);
      if (!code || !/^\s*root\s*=/m.test(code)) return plain;
      const out = { title, summary, openui_lang: code };
      if (subtitle) out.subtitle = subtitle;
      if (characters.encode(JSON.stringify(out)).length > 49152) return plain;
      return out;
    }
    if (Array.isArray(answer?.blocks) && answer.blocks.length) {
      if (!safeBlocks(answer.blocks)) return plain;
      const out = { title, summary, blocks: answer.blocks };
      if (subtitle) out.subtitle = subtitle;
      if (characters.encode(JSON.stringify(out)).length > 49152) return plain;
      return out;
    }
    const html = text(answer?.html, 32768);
    const css = text(answer?.css ?? "", 12288);
    const js = text(answer?.js ?? "", 16384);
    if (!html || css === null || js === null) return plain;
    const total = [title, subtitle, summary, html, css, js].reduce((size, value) => size + characters.encode(value).length, 0);
    if (total > 49152 || !safeCSS(css) || !safeMarkup(html)) return plain;
    const out = { title, summary, html, css, js };
    if (subtitle) out.subtitle = subtitle;
    return out;
  }

  function theme() {
    const root = document.documentElement;
    const computed = getComputedStyle(root);
    return {
      name: root.dataset.theme === "dark" ? "dark" : "light",
      tokens: Object.fromEntries(tokens.map(key => [key, computed.getPropertyValue(key).trim()])),
    };
  }

  function sync(card) {
    card.summary.hidden = card.ready && card.expanded;
    card.toggle.hidden = !card.ready;
    card.toggle.textContent = card.expanded ? "查看摘要" : "展开交互视图";
    card.toggle.setAttribute("aria-expanded", String(card.expanded));
    if (card.frame) card.frame.hidden = !card.expanded;
    if (card.openuiHost) card.openuiHost.hidden = !card.expanded;
  }

  function unmount(card) {
    clearTimeout(card.timeout);
    card.frame?.remove();
    card.frame = null;
    if (card.unmountOpenUI) {
      try { card.unmountOpenUI(); } catch { /* ignore */ }
      card.unmountOpenUI = null;
    }
    card.openuiHost?.remove();
    card.openuiHost = null;
    card.ready = false;
    sync(card);
  }

  function mount(card) {
    if (mode === "off") return;
    if (card.answer.openui_lang && !card.openuiHost && window.BiscuitOpenUI?.mountOpenUIAnswer) {
      const host = document.createElement("div");
      host.className = "visual-answer__openui";
      card.element.append(host);
      card.openuiHost = host;
      card.unmountOpenUI = window.BiscuitOpenUI.mountOpenUIAnswer(host, {
        code: card.answer.openui_lang,
        summary: card.answer.summary,
        isStreaming: false,
        onDraft: (draft) => {
          const clean = text(draft, 1000);
          if (clean) writeDraft(clean);
        },
      });
      card.ready = true;
      sync(card);
      return;
    }
    if ((!card.answer.blocks && !card.answer.html) || card.frame) return;
    const frame = document.createElement("iframe");
    frame.className = "visual-answer__frame";
    frame.title = card.answer.title;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.addEventListener("load", () => {
      if (frame !== card.frame || !frame.isConnected) return;
      frame.contentWindow.postMessage({ type: "biscuit-ui:init", answer: card.answer,
        theme: theme(), language: document.documentElement.lang }, "*");
    }, { once: true });
    card.frame = frame;
    frame.src = "biscuit-widget://host/";
    card.element.append(frame);
    card.timeout = setTimeout(() => { if (!card.ready) unmount(card); }, 5000);
    sync(card);
  }

  window.addEventListener("message", event => {
    if (mode === "off" || event.origin !== "null" || !event.source) return;
    const card = [...cards].find(item => item.frame?.contentWindow === event.source && item.frame.isConnected);
    if (!card) return;
    const message = event.data;
    if (message?.type === "biscuit-ui:resize" && Number.isFinite(message.height)) {
      clearTimeout(card.timeout);
      card.ready = true;
      card.frame.style.height = Math.max(48, Math.min(680, Math.round(message.height))) + "px";
      sync(card);
    } else if (message?.type === "biscuit-ui:draft" && card.ready && card.expanded) {
      const draft = text(message.text, 1000);
      if (draft) writeDraft(draft);
    } else if (message?.type === "biscuit-ui:fallback") {
      unmount(card);
    }
  });

  window.addEventListener("biscuit:theme", () => {
    const value = theme();
    for (const { frame } of cards) frame?.contentWindow?.postMessage({ type: "biscuit-ui:theme", theme: value }, "*");
  });

  function clearSkeleton() {
    pendingSkeleton?.block?.remove();
    pendingSkeleton = null;
  }

  return {
    progress(makeParent, bytes = 0) {
      if (mode === "off") return;
      if (!pendingSkeleton || !pendingSkeleton.block.isConnected) {
        const body = makeParent();
        const blockEl = body.closest(".block");
        const box = document.createElement("div");
        box.className = "visual-answer visual-answer--loading";
        box.setAttribute("role", "status");
        box.setAttribute("aria-live", "polite");
        box.innerHTML = `<div class="visual-answer__header"><strong>正在构建交互视图…</strong><span class="visual-answer__meta"></span></div>
          <div class="visual-answer__skeleton" aria-hidden="true"><span></span><span></span><span></span></div>`;
        body.append(box);
        pendingSkeleton = { block: blockEl, body, meta: box.querySelector(".visual-answer__meta") };
      }
      if (Number.isFinite(bytes) && bytes > 0) {
        pendingSkeleton.meta.textContent = bytes >= 1024 ? (bytes / 1024).toFixed(1) + " KB" : bytes + " B";
      }
    },
    cancelPending: clearSkeleton,
    add(parent, payload) {
      clearSkeleton();
      const answer = read(payload);
      const element = document.createElement("article");
      element.className = "visual-answer";
      element.setAttribute("aria-label", answer.title);
      const header = document.createElement("div");
      header.className = "visual-answer__header";
      const title = document.createElement("strong");
      title.textContent = answer.title;
      const toggle = document.createElement("button");
      toggle.type = "button";
      const summary = document.createElement("p");
      summary.className = "visual-answer__summary";
      summary.textContent = answer.summary;
      header.append(title, toggle);
      element.append(header, summary);
      parent.append(element);
      const card = { answer, element, summary, toggle, expanded: true, ready: false, frame: null };
      toggle.onclick = () => { card.expanded = !card.expanded; sync(card); };
      cards.add(card);
      sync(card);
      mount(card);
    },
    setMode(value) {
      if (!["auto", "off"].includes(value) || mode === value) return;
      mode = value;
      for (const card of cards) {
        if (mode === "off") unmount(card);
        else mount(card);
      }
    },
    clear() {
      clearSkeleton();
      for (const card of cards) unmount(card);
      cards.clear();
    },
  };
}
