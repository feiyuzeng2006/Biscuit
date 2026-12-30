"use strict";

const DESKTOP = window.feiyuDesktop;
document.body.dataset.platform = DESKTOP?.platform || "";

const $ = (id) => document.getElementById(id);
const streamEl = $("stream");
const conversation = $("conversation");
const passStage = $("pass-stage");
const sheetEl = $("sheet");
const inputEl = $("input");
const paletteEl = $("palette");
const modelsEl = $("models");
const modelPill = $("model");
const updateThinking = createThinkingControl($("thinking-control"), (...args) => send(...args));

let busy = false;
let thinkingStatus = {};
let saying = null;
let sayingText = "";

let commands = [];
let seenAsk = new Set();
let wantHelp = false;
let clips = [];
const boots = new Map();
let toEnd = null;

let away = document.visibilityState === "hidden";
let windowHidden = false;
function streamHidden() { return windowHidden || document.hidden; }
const unseen = { mark: null, count: 0 };
let pendingAsk = null;
let connectionGeneration = 0;
let turnFrom = 0;
let lastSaid = "";
const motion = matchMedia("(prefers-reduced-motion: reduce)");
let follow = true;
let programTop = null;
let lastTop = 0;
let lastScrollLimit = 0;
let scrollDirty = false;
let scrollAt = 0;

function followLatest(on) {
  follow = on;
  sheetEl.toggleAttribute("data-follow", on);
  if (on) keepBottom(true);
  else scrollAt = 0;
  drawToEnd();
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function plainLine(text) {
  const line = String(text || "").split("\n").map((l) => l.trim())
    .find((l) => l && !l.startsWith("```")) || "";
  return line.replace(/^(#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, "").replace(/[*`]/g, "").slice(0, 120);
}

function bottomGap() {
  return Math.max(0, sheetEl.scrollHeight - sheetEl.clientHeight - sheetEl.scrollTop);
}

function atBottom() { return bottomGap() <= 8; }

function scrollToTop(top) {
  sheetEl.scrollTop = top;
  programTop = lastTop = sheetEl.scrollTop;
  lastScrollLimit = sheetEl.scrollHeight - sheetEl.clientHeight;
}

function keepBottom(wasDown) {
  if (conversation.hasAttribute("data-welcome")) {
    scrollDirty = false;
    drawToEnd();
    return;
  }
  if (wasDown && follow) {
    scrollDirty = true;
    scheduleStream();
  }
  drawToEnd();
}

function block(label, cls, parent = streamEl) {
  const el = document.createElement("div");
  el.className = "block" + (cls ? " " + cls : "");
  el.innerHTML = `<div class="block__label">${esc(label)}</div><div class="block__body"></div>`;
  parent.append(el);
  if (parent === streamEl) {
    if (conversation.hasAttribute("data-welcome")) syncHello();
    markUnseen(el, follow);
    keepBottom(follow);
  }
  return el.lastElementChild;
}

function markUnseen(el, wasDown) {
  if (el.classList.contains("block--wait")) return;     // 「在跑」来了又走，不算数
  if (!away && wasDown) return;                          // 长在眼前的，就是看见了
  if (!unseen.mark || !unseen.mark.isConnected || !unseen.count) {
    if (unseen.mark) unseen.mark.remove();
    unseen.mark = document.createElement("div");
    unseen.mark.className = "unread";
    unseen.mark.setAttribute("role", "separator");
    unseen.mark.textContent = "以下是新的";
    el.before(unseen.mark);
  }
  unseen.count += 1;
}

function sawAll() {
  if (away || !follow || !unseen.count || !atBottom()) return;
  unseen.count = 0;
  drawToEnd();
}

function dropUnread() {
  if (unseen.mark) unseen.mark.remove();
  unseen.mark = null;
  unseen.count = 0;
  drawToEnd();
}

function drawToEnd() {
  if (!toEnd) return;      // 它在文件末尾才建
  toEnd.hidden = follow && !unseen.count;
  const n = unseen.count;
  if (n) {
    toEnd.dataset.count = "1";
    toEnd.querySelector(".to-end__n > span").textContent = `${n} 条新`;
  } else {
    delete toEnd.dataset.count;
  }
  toEnd.title = n ? `${n} 条新的，跳到第一条` : "回到最新";
  toEnd.setAttribute("aria-label", toEnd.title);
}

const welcome = document.createElement("section");
welcome.id = "hello";
let studio;
function openConnections() {
  selectShelfTab("models");
  if (shelfOpen()) drawShelf();
  else showShelf(true);
  revealDetail($("shelf-pane"));
  if (!$("shelf-pane").querySelector(".shelf__back")?.getClientRects().length) {
    $("shelf-list").querySelector("[aria-current=true] button")?.focus();
  }
}
function openBiscuitPass() {
  showBiscuitPass(true);
}
function passOpen() { return !passStage.hidden; }
function showBiscuitPass(on) {
  if (on === passOpen()) return;
  if (on) {
    showShelf(false);
    if (termOn) showTerm(false);
    if (drawerMode) setSide(false, false);
    if (COMPACT.matches && document.body.dataset.files === "on") $("act-files").click();
    closeMenus();
  }
  conversation.hidden = on;
  passStage.hidden = !on;
  studio?.update({ passVisible: on });
  if (on) {
    $("open-pass").setAttribute("aria-current", "page");
    if (online) send({ op: "models" });
    passStage.querySelector(".pass-stage__scroll").scrollTop = 0;
    if (passStage.inert) requestAnimationFrame(() => { if (passOpen()) $("pass-title").focus(); });
    else $("pass-title").focus();
  } else {
    $("open-pass").removeAttribute("aria-current");
    inputEl.focus();
  }
}
function openNavigator() { studio?.open("find"); }
$("find-code").onclick = openNavigator;
$("open-delivery").onclick = () => studio?.open("delivery");
$("open-pass").onclick = openBiscuitPass;
$("pass-close").onclick = () => showBiscuitPass(false);
$("mode").onclick = () => send({ op: "cycle_mode" });
$("shelf-close").onclick = () => showShelf(false);
$("plan-hint").querySelector("button").onclick = () => DESKTOP.core.invoke("open_url", {
  url: "https://chatgpt.com/settings/usage"
}).catch(() => sayOnce("usage", "无法打开 ChatGPT 用量页面"));

function syncThemeToggle() {
  const dark = document.documentElement.dataset.theme === "dark";
  const label = dark ? "主题：纯黑深色，切换到浅色" : "主题：纯白浅色，切换到深色";
  const btn = $("theme-toggle");
  btn.title = label;
  btn.setAttribute("aria-label", label);
}
$("theme-toggle").onclick = () => {
  const dark = document.documentElement.dataset.theme === "dark";
  const apply = () => setTheme(dark ? "light" : "dark");
  if (window.switchThemeWithRipple) window.switchThemeWithRipple($("theme-toggle"), apply);
  else apply();
};
window.addEventListener("biscuit:theme", syncThemeToggle);
syncThemeToggle();

try {
  const savedNav = Number(localStorage.getItem("feiyu.side.width"));
  if (savedNav >= 170 && savedNav <= 420) {
    document.documentElement.style.setProperty("--nav-width", savedNav + "px");
  }
} catch { /* Optional layout preference. */ }
$("side-resizer").addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || drawerMode) return;
  event.preventDefault();
  const handle = event.currentTarget;
  handle.dataset.dragging = "1";
  document.body.style.cursor = "col-resize";
  const move = (e) => {
    const width = Math.round(Math.max(170, Math.min(420, e.clientX)));
    document.documentElement.style.setProperty("--nav-width", width + "px");
  };
  const up = () => {
    delete handle.dataset.dragging;
    document.body.style.cursor = "";
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    const current = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--nav-width"), 10);
    if (current >= 170) try { localStorage.setItem("feiyu.side.width", String(current)); } catch {}
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
});

function syncHello() {
  const empty = !streamEl.querySelector(".block:not(.block--wait)");
  conversation.toggleAttribute("data-welcome", empty);
  if (empty && !welcome.isConnected) {
    streamEl.prepend(welcome);
    scrollToTop(0);
  }
  if (!empty) welcome.remove();
  studio?.update({ visible: empty });
  inputEl.placeholder = empty ? "输入任务，@ 引用文件，/ 查看命令" : "继续任务…";
}

function inline(text) {
  const tokens = /`([^`]+)`|(!?)\[([^\]]*)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*/g;
  let out = "", end = 0;
  for (const match of text.matchAll(tokens)) {
    const [raw, code, image, label, target, strong] = match;
    out += esc(text.slice(end, match.index));
    end = match.index + raw.length;
    if (code !== undefined) out += "<code>" + esc(code) + "</code>";
    else if (strong !== undefined) out += "<strong>" + inline(strong) + "</strong>";
    else if (/^https?:\/\//i.test(target)) {
      out += '<a href="' + esc(target) + '" target="_blank" rel="noreferrer noopener">' + esc(label || target) + '</a>';
    } else if (image && !/^[a-z][a-z0-9+.-]*:/i.test(target)) {
      out += '<span class="shot" data-src="' + esc(target) + '"><span class="shot__caption">'
        + esc(label || target) + '</span></span>';
    } else out += esc(raw);
  }
  return out + esc(text.slice(end));
}

const MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
               gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };

async function imgSrc(path) {
  if (!DESKTOP) throw Error("文件预览需要桌面工作台");
  const buf = await DESKTOP.core.invoke("read_image", { path });
  const kind = MIME[String(path).split(".").pop().toLowerCase()] || "image/png";
  return URL.createObjectURL(new Blob([buf], { type: kind }));
}

function showShot(target, path) {
  const fig = document.createElement("figure");
  fig.className = "shot";
  fig.innerHTML = `<figcaption>${esc(path)}</figcaption>`;
  target.append(fig);
  imgSrc(path).then((url) => {
    const img = new Image();
    img.src = url;
    img.alt = path;
    img.onload = () => URL.revokeObjectURL(url);
    img.onerror = () => URL.revokeObjectURL(url);
    fig.prepend(img);
  }).catch((err) => {
    fig.dataset.failed = "1";
    fig.querySelector("figcaption").textContent = path + " —— 画不出来：" + err;
  });
}

function fillShots(root) {
  root.querySelectorAll(".shot[data-src]:not([data-loaded])").forEach((fig) => {
    const src = fig.dataset.src;
    fig.dataset.loaded = "1";
    const unavailable = () => {
      fig.dataset.failed = "1";
      fig.title = "无法预览图片";
    };
    imgSrc(src).then((url) => {
      const img = new Image();
      img.alt = fig.querySelector(".shot__caption").textContent;
      img.onload = () => URL.revokeObjectURL(url);
      img.onerror = () => { URL.revokeObjectURL(url); img.remove(); unavailable(); };
      img.src = url;
      fig.prepend(img);
    }).catch(unavailable);
  });
}

const CODE_NUMS = 400;   // 再长就不画行号：几千行的输出画出来也没人数

const COPY_ICONS =
  '<svg class="copy-glyph copy-glyph-copy" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 3.2V3a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.2"/></svg>' +
  '<svg class="copy-glyph copy-glyph-done" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5"/></svg>';

function codeBlock(text, lang) {
  const rows = text.split("\n");
  const nums = rows.length > 1
    ? `<span class="code__nums" aria-hidden="true">${rows.slice(0, CODE_NUMS).map((_, n) => n + 1).join("\n")}</span>`
    : "";
  return '<figure class="code">'
    + '<figcaption class="code__bar">'
    + `<span class="code__lang">${esc(lang || "")}</span>`
    + `<button class="code__copy" type="button" data-copy aria-label="复制代码" title="复制代码">${COPY_ICONS}</button>`
    + "</figcaption>"
    + `<div class="code__body">${nums}<pre><code>${esc(text)}</code></pre></div>`
    + "</figure>";
}

function mdParts(lines, start = 0, boundaries) {
  const out = [];
  let i = start;
  const isRow = (s) => /^\s*\|.*\|\s*$/.test(s);
  const cells = (s) => s.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    boundaries?.push(i);

    const fence = /^\s*```\s*([\w+#.-]*)/.exec(line);
    if (fence) {
      const body = [];
      const header = i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      if (i === lines.length && body.length && boundaries) boundaries.fence = header;
      i++;
      out.push(codeBlock(body.join("\n"), fence[1]));
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push("<hr>"); i++; continue; }

    const head = /^(#{1,6})\s+(.*)$/.exec(line);
    if (head) {
      const level = Math.min(head[1].length, 3);
      out.push(`<h${level}>${inline(head[2])}</h${level}>`);
      i++;
      continue;
    }
    if (isRow(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const align = cells(lines[i + 1]).map((c) => (c.endsWith(":") ? "right" : "left"));
      const head2 = cells(line);
      i += 2;
      const body = [];
      while (i < lines.length && isRow(lines[i])) body.push(cells(lines[i++]));
      const th = head2.map((c, n) => `<th style="text-align:${align[n] || "left"}">${inline(c)}</th>`);
      const tr = body.map(
        (row) => "<tr>" + row.map((c, n) =>
          `<td style="text-align:${align[n] || "left"}">${inline(c)}</td>`).join("") + "</tr>");
      out.push(`<table><thead><tr>${th.join("")}</tr></thead><tbody>${tr.join("")}</tbody></table>`);
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const body = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      out.push(`<blockquote>${md(body.join("\n"))}</blockquote>`);
      continue;
    }

    const bullet = /^\s*([-*+]|\d+[.)])\s+/;
    if (bullet.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items = [];
      while (i < lines.length && bullet.test(lines[i])) {
        items.push(lines[i].replace(bullet, ""));
        i++;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !bullet.test(lines[i])) {
          items[items.length - 1] += " " + lines[i].trim();
          i++;
        }
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.map((t) => `<li>${inline(t)}</li>`).join("")}</${tag}>`);
      continue;
    }

    const para = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|>|#{1,6}\s|---)/.test(lines[i])
           && !bullet.test(lines[i]) && !isRow(lines[i])) {
      para.push(lines[i++]);
    }
    if (!para.length) para.push(lines[i++]);
    out.push(`<p>${inline(para.join("\n"))}</p>`);
  }
  return out;
}

const md = (src) => mdParts(String(src).split("\n")).join("");

const LOW = 1;      // 少于这个数就染成 alert 色（单位跟着接口走，不换算）

function drawCredits(got) {
  const box = $("s-left");
  const sep = $("s-left-sep");
  if (!got || !got.shown) {
    box.hidden = sep.hidden = true;
    box.textContent = "";
    delete box.dataset.low;
    box.title = (got && got.why) || "";
    document.body.removeAttribute("data-low-credit");
    return;
  }
  box.hidden = sep.hidden = false;
  box.textContent = "余 " + got.shown;
  box.dataset.low = typeof got.left === "number" && got.left < LOW ? "1" : "0";
  document.body.toggleAttribute("data-low-credit", box.dataset.low === "1");
  const bits = [];
  if (typeof got.total === "number") bits.push("充值 " + got.unit + got.total);
  if (typeof got.used === "number") bits.push("已用 " + got.unit + got.used.toFixed(4));
  bits.push("点一下现查一次");
  box.title = bits.join(" · ");
}

$("s-left").onclick = () => {
  $("s-left").textContent = "余 …";
  send({ op: "credits" });
};

let noteHeld = false;

function setDot(state, text, notice = false) {
  if (state === "ready" && !notice && DESKTOP && document.body.dataset.needModel) {
    state = "setup";
    text = "待连接模型";
  }
  noteHeld = false;
  $("dot").dataset.state = state;
  $("s-state").textContent = text;
  $("s-state").title = text;
  const label = pendingAsk ? "待确认" : ({ ready: "就绪", busy: "运行中", slow: "运行中", off: "离线" })[state] || text;
  const summary = notice ? text : label;
  if ($("side-status").lastElementChild.textContent !== summary) $("side-status").lastElementChild.textContent = summary;
  $("bar-status").firstElementChild.dataset.state = state;
  $("bar-status").setAttribute("aria-label", "工作台状态 · " + summary);
  $("bar-status").toggleAttribute("data-attention", notice || ["off", "risk", "slow"].includes(state));
  $("bar-status").title = text;
}

function sayOnce(state, text) {
  setDot(state, text, true);

  noteHeld = true;
}

const SLOW_AFTER = 90;
let waitFrom = 0;
let waitTick = 0;
let thoughtSize = 0;

function clock(secs) {
  const m = Math.floor(secs / 60);
  return m ? `${m}:${String(secs % 60).padStart(2, "0")}` : `${secs}s`;
}

function drawWait(ambient) {
  if (!waitFrom) return;
  const secs = Math.round((Date.now() - waitFrom) / 1000);
  const slow = !pendingAsk && secs >= SLOW_AFTER;
  const what = pendingAsk
    ? `等你点头 ${clock(Math.round((Date.now() - pendingAsk.from) / 1000))}`
    : thoughtSize ? `在想 ${clock(secs)}（已想 ${thoughtSize} 字）`
                  : `干活中 ${clock(secs)}`;
  if (!(ambient && noteHeld))
    setDot(pendingAsk?.card.classList.contains("ask--danger") ? "risk" : slow && !thoughtSize ? "slow" : "busy",
           slow && !thoughtSize ? `${what} · 比平时慢，还在等 · esc 中断`
                                : `${what} · esc 中断`);
  if (waitBlock) {
    waitBlock.querySelector(".churn__clock").textContent = clock(secs);
    waitBlock.querySelector(".churn__what").textContent =
      slow ? "等模型回话 · 比平时慢，还在等" : "等模型回话";
  }
  thinkHead();
}

function startWait() {
  if (waitFrom) return;                 // 已经在计了，别把秒数清零
  waitFrom = Date.now();
  thoughtSize = 0;
  drawWait();
  waitTick = setInterval(() => drawWait(true), 1000);
}

function stopWait() {
  clearInterval(waitTick);
  waitFrom = 0;
  waitTick = 0;
  thoughtSize = 0;
  showWait(false);
  closeThinking();
  dropAsk();          // 这一轮都停了，卡上的数字键不再算数
}

let think = null;         // { block, head, body, wrap, text, from, touched }

function thinkHead() {
  if (!think) return;
  const secs = Math.round((Date.now() - think.from) / 1000);
  think.head.querySelector(".think__what").textContent =
    think.done ? `思考轨迹 · 用时 ${secs ? clock(secs) : "<1 秒"}` : `思考中 · ${clock(secs)}`;
}

function openThinking() {
  if (think) return;
  const body = block("在想", "block--think");
  addAgentBrand(body);
  body.insertAdjacentHTML("beforeend",
    '<div class="think" data-open="1">'
    + '<button class="think__head" type="button" aria-expanded="true">'
    + `<span class="think__mark">${SPARK}</span>`
    + '<span class="think__what"></span>'
    + '<span class="think__chev" aria-hidden="true"></span>'
    + "</button>"
    + '<div class="think__wrap"><div class="think__body"><div class="prose"></div></div></div>'
    + "</div>");
  const box = body.lastElementChild;
  const it = {
    box,
    head: box.querySelector(".think__head"),
    prose: box.querySelector(".prose"),

    from: Date.now(),
    done: false,
    touched: false,      // 人自己点过展开/收起没有
  };
  it.head.onclick = () => {
    it.touched = true;
    const open = it.box.dataset.open === "1";
    it.box.dataset.open = open ? "0" : "1";
    it.head.setAttribute("aria-expanded", String(!open));
  };
  think = it;
  thinkHead();
  return it;
}

function closeThinking() {
  if (!think) return;
  settleText();
  finishMarkdown(think.prose);
  think.done = true;
  think.box.dataset.done = "1";      // 记号停下来，见 .think:not([data-done])
  thinkHead();
  if (!think.touched) {
    think.box.dataset.open = "0";
    think.head.setAttribute("aria-expanded", "false");
  }
  think = null;
}

let waitBlock = null;
let waitArm = 0;
const WAIT_AFTER = 800;

function armWait() {
  if (waitArm || waitBlock) return;
  waitArm = setTimeout(() => { waitArm = 0; showWait(true); }, WAIT_AFTER);
}

function showWait(on) {
  if (!on) {
    clearTimeout(waitArm);
    waitArm = 0;
    if (waitBlock) { waitBlock.closest(".block").remove(); waitBlock = null; syncHello(); }
    return;
  }
  if (waitBlock || !busy) return;
  waitBlock = block("在跑", "block--wait");
  waitBlock.innerHTML =
    '<div class="churn"><span class="churn__grid" aria-hidden="true">'
    + "<i></i>".repeat(9)
    + '</span><span class="churn__what">等模型回话</span>'
    + '<span class="churn__clock mono"></span></div>';
  drawWait(true);
}

function shortPath(raw, cap = 46) {
  const short = (raw || "—").replace(/^\/home\/[^/]+/, "~");
  return short.length > cap ? "…" + short.slice(-(cap - 1)) : short;
}

function setStatus(s) {
  if (!s) return;
  if (DESKTOP) online = true;
  busy = !!s.busy;
  thinkingStatus = s;
  reflectThinking();
  if (!modelsEl.hidden) drawModelsList();
  if (s.workspace && !DESKTOP) {
    $("s-cwd").textContent = shortPath(s.workspace);
    $("s-cwd").title = s.workspace;
  }
  const signedOut = s.subscription === "chatgpt" && s.account_connected === false;
  $("model").textContent = signedOut ? "重新登录 ChatGPT" : s.ready
    ? (s.subscription ? s.model : s.name || s.model || "—") : "连接模型";
  $("plan-hint").hidden = s.subscription !== "chatgpt";
  $("plan-hint").querySelector("span").textContent = s.subscription === "chatgpt" ?
    [signedOut ? "ChatGPT 已退出" : "使用 ChatGPT 套餐", s.account_label].filter(Boolean).join(" · ") : "";
  if (DESKTOP && s.workspace === deskNow && typeof s.needs_project === "boolean") {
    if (s.needs_project) document.body.dataset.needDesk = "1";
    else delete document.body.dataset.needDesk;
  }
  studio?.update({ status: s, needDesk: !!document.body.dataset.needDesk });
  if (!s.ready && !models && DESKTOP && online) send({ op: "models" });
  $("model").setAttribute("aria-label", "切换模型 · " + $("model").textContent);
  $("model").title = s.name || $("model").textContent;
  if (s.ready && !signedOut) delete document.body.dataset.needModel;
  else document.body.dataset.needModel = "1";
  const modes = { default: "默认", auto: "自动", plan: "计划", readonly: "只读" };
  $("s-mode").textContent = modes[s.mode] || s.mode || "—";
  $("mode").querySelector("span").textContent = $("s-mode").textContent;
  $("mode").setAttribute("aria-label", "权限模式 · " + $("s-mode").textContent);
  $("mode").disabled = busy;
  $("s-mode").title = s.mode === "auto" ? "自动模式会跳过工具确认" : "";
  $("s-mode").style.color = s.mode === "auto" ? "var(--alert)" : "";
  document.body.toggleAttribute("data-auto-mode", s.mode === "auto");
  if (s.context_limit > 0) {
    const pct = Math.round((s.context / s.context_limit) * 100);
    $("s-ctx").textContent = `上下文 ${pct}% · ${s.context}/${s.context_limit}`;
    $("s-ctx").title = `${s.context} / ${s.context_limit} token`;
    $("s-ctx").removeAttribute("style");
    if (pct > 0) $("s-ctx").style.setProperty("--pct", Math.min(100, pct) + "%");
  } else {
    $("s-ctx").textContent = "上下文 —";
    $("s-ctx").removeAttribute("title");
    $("s-ctx").removeAttribute("style");
  }
  if (Number.isFinite(s.cost)) {
    $("s-cost").textContent =
      !s.cost ? "¥0" : s.cost < 0.01 ? "<¥0.01" : "¥" + s.cost.toFixed(2);
    $("s-cost").title = "这段对话累计 ¥" + s.cost.toFixed(4);
  } else {
    $("s-cost").textContent = "—";
    $("s-cost").title = "未提供价格";
  }
  drawCredits(s.credits);
  if (s.version) $("s-ver").textContent = "v" + s.version;
  syncSubmit();
  if (busy) {
    startWait();
  } else if (!pendingAsk) {
    stopWait();
    setDot("ready", "就绪");
  }
}

const liveMarkdown = new WeakMap();
const deferredMarkdown = new Set();

function appendMarkdown(host, delta) {
  let state = liveMarkdown.get(host);
  if (!state) {
    state = { lines: [""], pending: [], parts: [], start: 0, fixed: 0 };
    liveMarkdown.set(host, state);
  }
  state.pending.push(delta);
}
function paintInto(host) {
  const state = liveMarkdown.get(host);
  if (!state?.pending.length) return;
  const delta = state.pending.join("");
  const selection = window.getSelection();
  if (host.isConnected && selection?.rangeCount && !selection.isCollapsed) {
    const range = selection.getRangeAt(0);
    const tail = host.children;
    if ([tail[state.fixed], tail[state.fixed + 1]].some(node => node && range.intersectsNode(node))) {
      deferredMarkdown.add(host);
      return;
    }
  }
  deferredMarkdown.delete(host);
  const [first, ...rest] = delta.split("\n");
  state.pending.length = 0;
  const end = state.lines.length - 1;
  const oldLine = state.lines[end];
  state.lines[end] += first;
  for (const line of rest) state.lines.push(line);
  const fence = state.fence;
  const tail = host.lastElementChild;
  if (!fence && !rest.length && oldLine.trim() && state.parts.at(-1)?.startsWith("<p>") && tail?.childNodes.length === 1
      && tail.firstChild.nodeType === Node.TEXT_NODE && !/[*_`!\[\]()|]/.test(delta)
      && !/^\s*(?:[#>+*-]|\d+[.)])/.test(oldLine)) {
    tail.firstChild.appendData(delta);
    state.parts[state.parts.length - 1] = state.parts.at(-1).slice(0, -4) + esc(delta) + "</p>";
    return;
  }
  if (fence && !/^\s*```/.test(state.lines[end]) && !rest.some(line => /^\s*```/.test(line))) {
    const code = fence.figure.querySelector("code");
    if (code.firstChild) code.firstChild.appendData(delta);
    else code.append(delta);
    const count = Math.min(CODE_NUMS, state.lines.length - fence.header - 1);
    if (count > Math.max(1, fence.count)) {
      let numbers = fence.figure.querySelector(".code__nums");
      if (!numbers) {
        numbers = document.createElement("span");
        numbers.className = "code__nums";
        numbers.setAttribute("aria-hidden", "true");
        numbers.textContent = "1";
        fence.figure.querySelector(".code__body").prepend(numbers);
      }
      for (let n = Math.max(2, fence.count + 1); n <= count; ++n) numbers.firstChild.appendData("\n" + n);
    }
    fence.count = count;
    // The live code node differs from the last parsed fragment, even if closing
    // the fence produces that same fragment again.
    state.parts[state.parts.length - 1] = null;
    return;
  }

  const boundaries = [];
  const parts = mdParts(state.lines, state.start, boundaries);
  const previous = state.parts;
  const fragment = document.createDocumentFragment();
  const template = document.createElement("template");
  for (const [i, html] of parts.entries()) {
    if (html === previous[i]) continue;
    const existing = host.children[state.fixed + i];
    template.innerHTML = html;
    // Adopt before moving retained image nodes out of the live document.
    const next = document.adoptNode(template.content.firstElementChild);
    if (existing?.classList.contains("code") && next.classList.contains("code")) {
      existing.querySelector(".code__lang").textContent = next.querySelector(".code__lang").textContent;
      const code = existing.querySelector("code");
      const nextCode = next.querySelector("code").textContent;
      if (code.textContent !== nextCode) code.textContent = nextCode;
      existing.querySelector(".code__nums")?.remove();
      const numbers = next.querySelector(".code__nums");
      if (numbers) existing.querySelector(".code__body").prepend(numbers);
    } else {
      const shots = [...(existing?.querySelectorAll(".shot[data-src]") || [])];
      for (const shot of next.querySelectorAll(".shot[data-src]")) {
        const index = shots.findIndex(old => old.dataset.src === shot.dataset.src &&
          old.querySelector(".shot__caption").textContent === shot.textContent);
        if (index !== -1) shot.replaceWith(shots.splice(index, 1)[0]);
      }
      fillShots(next);
      if (existing?.tagName === next.tagName) existing.replaceChildren(...next.childNodes);
      else if (existing) existing.replaceWith(next);
      else fragment.append(next);
    }
  }
  while (host.children.length > state.fixed + parts.length) host.lastElementChild.remove();
  host.append(fragment);
  const fixed = Math.max(0, parts.length - 2);
  state.fixed += fixed;
  state.start = boundaries[fixed] ?? state.start;
  state.parts = parts.slice(fixed);
  state.fence = boundaries.fence == null ? undefined : {
    figure: host.lastElementChild,
    header: boundaries.fence,
    count: state.lines.length - boundaries.fence - 1,
  };
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
let queuedText = null;
let streamFrame = 0;
const progress = new Map();
let waitDirty = false;
let forming = null;
let preparing = null;

function queueText(host, delta) {
  if (queuedText && queuedText.host !== host) settleText();
  const now = performance.now();
  const queue = queuedText ??= {
    host, batches: [], head: 0, offset: 0, count: 0, tail: "", tailAt: now,
    oldest: now, receivedAt: now, frameAt: 0, rate: 36, credit: 0,
  };
  const parts = Array.from(segmenter.segment(queue.tail + delta), part => part.segment);
  queue.tail = parts.pop() || "";
  queue.tailAt = now;
  if (parts.length) {
    queue.batches.push(parts);
    queue.count += parts.length;
  }
  const gap = now - queue.receivedAt;
  if (gap > 0) {
    const weight = 1 - Math.exp(-gap / 200);
    queue.rate += weight * (parts.length * 1000 / Math.max(gap, 8) - queue.rate);
  }
  queue.receivedAt = now;
  if (motion.matches) settleText();
  else scheduleStream();
}

function paintText(stamp, settle = false) {
  const queue = queuedText;
  if (!queue) return;
  const endsWithJoiner = queue.tail.endsWith("\u200d");
  const firstComplete = !queue.frameAt && !queue.count && !endsWithJoiner;
  const tailDelay = endsWithJoiner ? 32 : 12;
  if (queue.tail && (settle || (queue.tail.isWellFormed() && (firstComplete || stamp - queue.tailAt >= tailDelay)))) {
    queue.batches.push([queue.tail]);
    queue.count++;
    queue.tail = "";
  }
  const elapsed = queue.frameAt ? Math.max(0, Math.min(50, stamp - queue.frameAt)) : 0;
  const overdue = stamp - queue.oldest >= 145;
  const rate = Math.max(Math.min(160, Math.max(36, 1.1 * queue.rate)), queue.count / .12);
  queue.credit += rate * elapsed / 1000;
  if (!queue.frameAt && queue.count) queue.credit = Math.max(1, queue.credit);
  if (queue.count) queue.frameAt = stamp;
  const budget = overdue ? 16_384 : queue.count > 512 ? 2048 : Math.floor(queue.credit);
  let remaining = settle ? queue.count : Math.min(queue.count, budget);
  const chunks = [];
  while (remaining > 0) {
    const batch = queue.batches[queue.head];
    const take = Math.min(remaining, batch.length - queue.offset);
    chunks.push(batch.slice(queue.offset, queue.offset + take).join(""));
    queue.offset += take;
    queue.count -= take;
    queue.credit = Math.max(0, queue.credit - take);
    remaining -= take;
    if (queue.offset === batch.length) { queue.head++; queue.offset = 0; }
  }
  if (chunks.length) {
    appendMarkdown(queue.host, chunks.join(""));
    paintInto(queue.host);
  }
  if (queue.head > 32 || !queue.count) {
    queue.batches.splice(0, queue.head);
    queue.head = 0;
  }
  if (!queue.count && !queue.tail) queuedText = null;
}

function settleText() { paintText(performance.now(), true); }

function finishMarkdown(host) {
  const state = liveMarkdown.get(host);
  if (state && deferredMarkdown.has(host)) state.closed = true;
  else liveMarkdown.delete(host);
}

function flushStream(stamp = performance.now(), settle = false) {
  if (streamFrame) cancelAnimationFrame(streamFrame);
  streamFrame = 0;
  if (follow && scrollDirty) {
    scrollDirty = false;
    const gap = bottomGap();
    const elapsed = scrollAt ? Math.max(0, Math.min(50, stamp - scrollAt)) : 16;
    scrollAt = stamp;
    if (gap > 0) {
      const tail = Math.min(80, gap);
      const left = motion.matches || settle || gap < 1 ? 0 : tail * Math.exp(-elapsed / 55);
      const advance = Math.min(gap, Math.max(1, gap - left));
      scrollToTop(sheetEl.scrollTop + advance);
      scrollDirty = gap - advance >= 1;
    }
    if (!scrollDirty) scrollAt = 0;
  }
  paintText(stamp, settle);
  if (forming) {
    if (!preparing || preparing.name !== forming.name) {
      clearPreparing();
      preparing = { name: forming.name, row: toolLine({ name: forming.name }) };
    }
    progress.set(preparing.row.querySelector(".tool__pending"), forming.size);
    forming = null;
  }
  for (const [row, size] of progress) row.textContent = `生成参数… ${size} 字`;
  progress.clear();
  if (waitDirty) drawWait();
  waitDirty = false;
  if ((queuedText && (queuedText.count || queuedText.tail.isWellFormed())) ||
      (follow && scrollDirty)) scheduleStream();
}

function scheduleStream() {
  if (!streamFrame && !streamHidden()) streamFrame = requestAnimationFrame(flushStream);
}

function closeSaying() {
  if (!saying) return;
  settleText();
  finishMarkdown(saying.lastElementChild);
  delete saying.dataset.live;
  if (sayingText.trim()) lastSaid = sayingText;
  saying = null;
  sayingText = "";
}

const TRACE_ICONS = {
  pending: '<circle cx="8" cy="8" r="5.75"/>',
  running: '<circle cx="8" cy="8" r="5.75"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/>',
  done: '<circle cx="8" cy="8" r="5.75"/><path d="m5.5 8 1.7 1.7L10.6 6"/>',
  error: '<circle cx="8" cy="8" r="5.75"/><path d="M8 5v3m0 2v.5"/>',
};
const SPARK = '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M7 2l1.2 3.8L12 7 8.2 8.2 7 12 5.8 8.2 2 7l3.8-1.2L7 2zm6.5 8v4m-2-2h4"/></svg>';

const toolNames = new Map(Object.entries({
  bash: "终端命令", read_file: "读取", write_file: "写入", edit_file: "编辑",
  list_files: "列出文件", search: "搜索", web_fetch: "读取网页", web_search: "搜索网页",
  task: "子任务", todo: "任务清单", job: "后台任务", remember: "保存记忆",
  skill: "技能", image_generate: "生成图片", code_map: "代码导航",
}));
function toolName(ev) {
  return toolNames.get(ev.tool || ev.name) || ev.label || ev.name || ev.tool || "操作";
}

function toolLine(ev) {
  const body = block("运行", "block--tool");
  addAgentBrand(body);
  const wrap = document.createElement("div");
  wrap.className = "tool";
  wrap.dataset.state = "pending";
  wrap.innerHTML = `<div class="tool__head"><svg class="icon tool__icon" viewBox="0 0 16 16" aria-hidden="true">${TRACE_ICONS.pending}</svg>
    <strong class="tool__name">${esc(toolName(ev))}</strong>
    <span class="tool__target">${esc(ev.target || "")}</span>
    <span class="tool__pending">准备执行</span></div>`;
  body.append(wrap);
  return wrap;
}

function linkToolFile(row, call) {
  const path = call?.args?.path;
  if (!studio || !["read_file", "write_file", "edit_file"].includes(call?.name) ||
      typeof path !== "string" || !path || path.startsWith("/") || path.includes(":") ||
      path.split(/[\\/]/).includes("..")) return;
  const target = row.querySelector(".tool__target");
  if (!target) return;
  const open = document.createElement("button");
  open.className = "tool__target";
  open.type = "button";
  open.textContent = path;
  open.title = "预览 " + path;
  open.onclick = () => studio.preview({ path, line: Number(call.args.offset) || 0 });
  target.replaceWith(open);
}

function traceState(row, state, text) {
  // Results follow consent, including the case of several pending parallel
  // calls. Move the original row so there is never a second "待确认" left over.
  if (row.dataset.waiting) {
    delete row.dataset.waiting;
    const body = row.parentElement;
    if (body.childElementCount === 1) streamEl.append(body.closest(".block"));
    else block("运行", "block--tool").append(row);
  }
  row.dataset.state = state;
  row.querySelector(".tool__icon").innerHTML = TRACE_ICONS[state];
  const pending = row.querySelector(".tool__pending");
  if (pending) {
    progress.delete(pending);
    pending.textContent = text;
  }
}

function clearPreparing() {
  preparing?.row.closest(".block").remove();
  preparing = null;
}

function detailLines(rows, className) {
  const list = document.createElement("ul");
  list.className = className;
  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const li = document.createElement("li");
    li.dataset.kind = row.kind || "";
    const line = String(row.text ?? "");
    li.textContent = ["+", "-"].includes(row.kind) && !line.startsWith(row.kind) &&
      !/^\s*\d+\s+[+-] /.test(line) ? row.kind + " " + line : line;
    fragment.append(li);
  }
  list.append(fragment);
  return list;
}

function foldLines(list, count) {
  if (count <= 12) return list;
  const box = document.createElement("div");
  box.className = "fold";
  box.dataset.open = "0";
  const more = document.createElement("button");
  more.type = "button";
  more.className = "fold__more";
  more.textContent = `还有 ${count - 6} 行`;
  more.setAttribute("aria-expanded", "false");
  more.onclick = () => {
    const open = box.dataset.open === "0";
    box.dataset.open = open ? "1" : "0";
    more.textContent = open ? "收起" : `还有 ${count - 6} 行`;
    more.setAttribute("aria-expanded", String(open));
  };
  box.append(list, more);
  return box;
}

const toolBlocks = new Map();
const toolSeen = new Map();
let agentBrand = false;

function addAgentBrand() {
  agentBrand = true;
}

function assistantBody(parent) {
  const body = block("Biscuit", "block--say", parent);
  addAgentBrand(body);
  return body;
}

function showHistory(history) {
  const fragment = document.createDocumentFragment();
  let turn;
  for (const row of rowsOf(history)) {
    if (!turn || row.role === "user") {
      turn = document.createElement("div");
      turn.className = "history-turn";
      fragment.append(turn);
    }
    if (row.role === "user") {
      block("你", "block--you", turn).textContent = row.text;
      agentBrand = false;
    } else {
      const body = assistantBody(turn);
      body.insertAdjacentHTML("beforeend", `<div class="prose">${md(row.text)}</div>`);
      fillShots(body);
    }
  }
  streamEl.append(fragment);
  syncHello();
  followLatest(true);
  scrollToTop(sheetEl.scrollHeight);
}

const rowsOf = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === "object") : []);
const textsOf = (x) => (Array.isArray(x) ? x.filter((r) => typeof r === "string") : []);

let interruptedTurn = false;
let invalidatedRefs = "";
const STREAM_BOUNDARIES = new Set([
  "tool_start", "tool_result", "preview", "ask", "turn_start", "turn_end", "opened", "resumed", "cleared",
  "hook", "note", "plan", "gone", "execution_start",
]);

function handle(ev) {
  if (ev.kind !== "verification_invalidated" && ev.kind !== "status" && ev.kind !== "execution_end")
    invalidatedRefs = "";
  if (interruptedTurn && ["text", "thinking", "tool_progress"].includes(ev.kind)) return;
  if (ev.kind === "text") {
    if (typeof ev.delta !== "string" || !ev.delta) return;
    thoughtSize = 0;
    if (!saying) {
      closeThinking();
      showWait(false);
      forming = null;
      clearPreparing();
      saying = assistantBody();
      saying.insertAdjacentHTML("beforeend", '<div class="prose"></div>');
      saying.dataset.live = "1";
    }
    sayingText += ev.delta;
    queueText(saying.lastElementChild, ev.delta);
    return;
  }
  if (ev.kind === "thinking") {
    thoughtSize = ev.size || 0;
    if (typeof ev.delta === "string" && ev.delta) {
      closeSaying();
      showWait(false);
      queueText((think || openThinking()).prose, ev.delta);
    }
    waitDirty = true;
    scheduleStream();
    return;
  }
  if (ev.kind === "tool_progress") {
    const id = ev.call_id ?? ev.id;
    const row = id !== undefined && toolBlocks.get(id)?.querySelector(".tool__pending");
    if (row) progress.set(row, ev.size);
    else if (ev.name) forming = { name: ev.name, size: ev.size };
    scheduleStream();
    return;
  }
  if (STREAM_BOUNDARIES.has(ev.kind)) flushStream(performance.now(), true);
  const wasDown = follow;
  switch (ev.kind) {
    case "execution_start":
    case "execution_end": {
      let target = ev.call_id && toolBlocks.get(ev.call_id);
      if (!target && ev.kind === "execution_start" && ev.call_id && toolSeen.has(ev.call_id)) {
        target = toolLine(toolSeen.get(ev.call_id));
        toolBlocks.set(ev.call_id, target);
      }
      if (target) {
        const running = ev.kind === "execution_start";
        traceState(target, running ? "running" : "pending",
          running ? `执行中 · ${ev.name}` : `执行结束 · ${ev.state}`);
      }
      break;
    }
    case "run_end":
      break;
    case "verification_invalidated":
      if (Array.isArray(ev.verification_refs) && ev.verification_refs.length) {
        const refs = JSON.stringify(ev.verification_refs);
        if (refs !== invalidatedRefs) {
          handle({kind: "note", level: "notice", text: "验证已失效 · " + ev.verification_refs.length});
          invalidatedRefs = refs;
        }
      }
      break;
    case "task_stopped":
      handle({kind: "note", level: "warn", text: "任务停止 · " + [ev.state, ev.reason].filter(Boolean).join(" · ")});
      break;
    case "task_resumed":
      if (["interrupted", "budget_stopped", "deadline_stopped", "blocked"].includes(ev.previous_state))
        handle({kind: "note", level: "notice", text: "任务继续 · " + ev.previous_state});
      break;
    case "hello":
    case "status":
      setStatus(ev);
      break;

    case "resumed":
      showHistory(ev.history);
      block("提示", "block--note").innerHTML =
        `<p class="note">接上了上次的对话（${esc(ev.about || "")}）</p>`;
      break;

    case "turn_start":
      interruptedTurn = false;
      closeSaying();
      closeThinking();
      agentBrand = false;
      turnFrom = Date.now();
      lastSaid = "";
      block("你", "block--you").textContent = ev.text;
      armWait();
      break;

    case "tool_start": {
      closeSaying();
      closeThinking();
      showWait(false);
      const id = ev.id || "";
      toolSeen.set(id, ev);
      if (preparing?.name === ev.name) {
        const { row } = preparing;
        preparing = null;
        row.querySelector(".tool__name").textContent = toolName(ev);
        row.querySelector(".tool__target").textContent = ev.target || "";
        traceState(row, "pending", "准备执行");
        toolBlocks.set(id, row);
      } else toolBlocks.set(id, toolLine(ev));
      break;
    }

    case "tool_result": {
      const cid = ev.id || "";
      const target = toolBlocks.get(cid)
        || toolLine(toolSeen.get(cid) || { label: "结果" });
      toolBlocks.delete(cid);
      traceState(target, ev.is_error ? "error" : "done", "");
      if (!ev.is_error) linkToolFile(target, toolSeen.get(cid));
      target.querySelector(".tool__pending")?.remove();
      const note = document.createElement("div");
      note.className = "tool__note";
      note.dataset.error = ev.is_error ? "1" : "0";
      note.textContent = ev.compact || ev.summary || "";
      target.querySelector(".tool__head").append(note);
      const detail = rowsOf(ev.detail);
      if (detail.length) {
        const details = document.createElement("div");
        details.className = "tool__detail";
        details.hidden = true;
        details.append(foldLines(detailLines(detail, "tool__lines"), detail.length));
        const toggle = document.createElement("button");
        toggle.className = "tool__toggle";
        toggle.type = "button";
        toggle.setAttribute("aria-label", "查看 " + target.querySelector(".tool__name").textContent + " 的详情");
        toggle.setAttribute("aria-expanded", "false");
        toggle.onclick = () => {
          details.hidden = !details.hidden;
          toggle.setAttribute("aria-expanded", String(!details.hidden));
        };
        target.querySelector(".tool__head").append(toggle);
        target.append(details);
      }

      if (ev.shows && !ev.is_error) showShot(target, ev.shows);
      armWait();      // 工具跑完了，接下来又是等模型
      break;
    }

    case "catalog":
      shelf.data.skills = rowsOf(ev.skills);
      shelf.data.tools = rowsOf(ev.tools);
      shelf.data.mcp = rowsOf(ev.mcp);
      shelf.got = true;
      if (shelfOpen()) drawShelf();
      break;

    case "detail":
      shelf.bodies[{ profile: "档案:" }[ev.what]
        ? { profile: "档案:" }[ev.what] + ev.name : ev.name] =
        ev.body || (ev.what ? "" : "（这份技能没有正文）");
      if (shelfOpen()) drawShelf();
      break;

    case "bots":
      break;

    case "delivery":
    case "activity":
    case "code_map":
    case "subscription":
      studio?.receive(ev);
      break;
    case "models":
      studio?.update({ models: ev.rows, modelsTrusted: ev.trusted === true });
      models = ev;
      if (shelfOpen()) drawShelf();
      drawModelsList();
      break;

    case "model_list":
      gotModelList(ev);
      break;

    case "settings":
      conf = ev;
      shelf.got = true;
      if (shelfOpen()) drawShelf();
      break;

    case "profiles":
      shelf.data.profiles = rowsOf(ev.rows);
      shelf.got = true;
      rowsOf(ev.rows).forEach((r) => { if (shelf.draft[r.name] === undefined)
        delete shelf.bodies["档案:" + r.name]; });
      if (shelfOpen()) drawShelf();
      break;

    case "boot": {
      boots.set(ev.what, ev.text);
      const slot = $("s-boot");
      slot.textContent = [...boots.values()].join(" · ");
      slot.style.color = ev.level === "warn" ? "var(--alert)" : "";
      slot.hidden = false;
      $("s-boot-sep").hidden = false;
      break;
    }

    case "hook": {
      const body = block("钩子", "block--note");
      body.innerHTML = `<p class="note" data-level="${ev.ok ? "notice" : "error"}">${esc(ev.text)}</p>`;
      break;
    }

    case "note": {
      if (savingModel) {
        if (ev.level === "error") {
          savingModel.fail(ev.text);
          savingModel = null;
        } else if (ev.text === "已保存 " + savingModel.name) {
          const saved = savingModel;
          savingModel = null;
          saved.done?.();
        }
      }
      const body = block(ev.level === "error" ? "出错" : ev.level === "warn" ? "注意" : "提示", "block--note");
      if (ev.topic === "verification" && ev.level === "notice") {
        const more = document.createElement("details");
        more.className = "check-note";
        more.innerHTML = '<summary>校验范围与日志</summary><p class="note"></p>';
        more.querySelector("p").textContent = ev.text;
        body.append(more);
        break;
      }
      body.innerHTML = `<p class="note" data-level="${esc(ev.level)}">${esc(ev.text)}</p>`;
      if (ev.act === "models") {
        const go = document.createElement("button");
        go.type = "button";
        go.className = "act act--go";
        go.textContent = "连接模型";
        go.onclick = openConnections;
        body.append(go);
      }
      break;
    }

    case "plan":
      block("方案", "block--say block--plan").innerHTML = `<div class="prose">${md(ev.text)}</div>`;
      break;

    case "preview":
      pendingPreview = rowsOf(ev.rows);
      break;

    case "ask":
      if (seenAsk.has(ev.id)) break;
      closeSaying();
      closeThinking();
      showWait(false);
      toolBlocks.forEach(row => {
        if (row.dataset.waiting) return;
        traceState(row, "pending", "待确认");
        row.dataset.waiting = "1";
      });
      askCard(ev);
      break;

    case "turn_end": {
      closeSaying();
      closeThinking();
      clearPreparing();
      toolBlocks.forEach(row => {
        delete row.dataset.waiting;
        traceState(row, "error", "未收到执行结果");
      });
      toolBlocks.clear();
      toolSeen.clear();
      pendingPreview = null;
      dropAsk();
      const secs = turnFrom ? Math.round((Date.now() - turnFrom) / 1000) : 0;
      if (away && secs >= LONG_TURN) {
        notifyUser(`跑完了（用时 ${clock(secs)}）`, plainLine(lastSaid) || "回来看看它做了什么");
      }
      turnFrom = 0;
      break;
    }

    case "sessions":
      drawTalks(rowsOf(ev.rows), ev.current, ev.new_request);
      break;

    case "opened":
      closeSaying();
      closeThinking();
      dropAsk();
      showShelf(false);
      showBiscuitPass(false);
      dropUnread();
      showHistory(ev.history);
      break;

    case "cleared":
      interruptedTurn = false;
      followLatest(true);
      closeSaying();
      stopWait();
      clearPreparing();
      toolBlocks.clear();
      toolSeen.clear();
      pendingPreview = null;
      streamEl.replaceChildren();
      deferredMarkdown.clear();
      agentBrand = false;
      dropUnread();
      syncHello();
      break;

    case "paths":
      mention = { prefix: ev.prefix || "", rows: textsOf(ev.rows) };
      showPalette();
      break;

    case "help":
      commands = rowsOf(ev.commands);
      cmdArgs = (ev.args && typeof ev.args === "object" && !Array.isArray(ev.args)) ? ev.args : {};
      if (wantHelp) {
        wantHelp = false;
        const rows = commands.map((c) =>
          `<tr><td><code>${esc(c.name)}</code></td><td>${esc(c.about)}</td></tr>`).join("");
        block("命令", "block--say").innerHTML =
          `<div class="prose"><table><tbody>${rows}</tbody></table></div>`;
      }
      break;

    case "gone":
      pendingTopic = null;
      connectionGeneration++;
      online = false;
      closeSaying();
      syncSubmit();
      stopWait();
      updateThinking();
      sayOnce("off", "Agent 已退出");
      break;
  }
  keepBottom(wasDown);
}

let pendingPreview = null;

const DANGER = [
  /\brm\s+-[a-z]*[rf]/,            // rm -rf / rm -f
  /\brmdir\b|\bunlink\b/,
  /\bgit\s+(push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s)/,
  /\bsudo\b|\bsu\s+-/,
  /\bmkfs|\bdd\s+if=|\bshred\b/,
  /\bchmod\s+-R|\bchown\s+-R/,
  /\b(drop|truncate)\s+table\b/i,
  /:\s*>\s*\/dev\/|>\s*\/dev\/sd/,
  /\bkill(all)?\s+-9\b/,
  /\bnpm\s+publish\b|\bcargo\s+publish\b/,
];

function looksDangerous(ev) {
  if (ev.type !== "approve") return false;
  const cmd = String((ev.args && ev.args.command) || "");
  return DANGER.some((re) => re.test(cmd));
}

function askCard(ev) {
  const danger = looksDangerous(ev);
  seenAsk.add(ev.id);
  const body = block("要你点头", "block--ask");
  const card = document.createElement("div");
  card.className = danger ? "ask ask--danger" : "ask";

  let question = "";
  let choices = [];
  if (ev.type === "approve") {
    const command = String(ev.args?.command || "");
    question = ev.args?.manual_check ? "确认重新运行校验" :
      danger && /\b(rm|rmdir|unlink|shred)\b/.test(command)
      ? "删除文件或目录"
      : "确认" + ({ bash: "运行终端命令", edit_file: "编辑文件", write_file: "写入文件" }[ev.tool] || toolName(ev));
    if (ev.args && ev.args.network) question += "（要联网）";
    choices = [
      ["yes", "同意一次", danger ? "btn--warning" : "btn--primary"],
      ["no", "拒绝", danger ? "btn--primary" : ""],
    ];
    if (!ev.args?.manual_check) choices.push(["all", "本轮都允许", "btn--wide"]);
    if (ev.rule) choices.push(["save", "永久允许", "btn--wide", ev.rule]);
  } else if (ev.type === "plan") {
    question = "按这个方案动手吗？";
    choices = [["yes", "动手", "btn--primary"], ["no", "还有意见", ""]];
  } else if (ev.type === "trust") {
    const what = { hooks: "项目钩子", mcp: "项目 MCP 服务器", skills: "项目技能" }[ev.what] || ev.what;
    question = ev.what === "verify"
      ? `${ev.where} 的自动校验会在沙箱外执行以下命令：\n${(ev.names || []).join("\n")}\n要信任并启用吗？`
      : `${ev.where} 里有${what}（${(ev.names || []).join("、")}），要启用吗？`;
    choices = [["yes", "启用", "btn--primary"], ["no", "不启用", ""]];
  } else {
    question = ev.question || "";
    choices = textsOf(ev.options).map(o => [o, o, ""]);
  }

  card.innerHTML = `<p class="ask__q">${danger ? '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2 15 14H1zM8 6v3m0 2v.5"/></svg>' : ""}<span>${esc(question)}</span>${danger ? '<small class="ask__effect">可能无法撤销</small>' : ""}</p>`;

  if (ev.type === "plan" && ev.plan) {
    const pre = document.createElement("div");
    pre.className = "prose";
    pre.innerHTML = md(ev.plan);
    card.append(pre);
  }
  if (ev.type === "approve") {
    card.dataset.approval = "1";
    const facts = [...new Set([ev.args?.command, ev.args?.fact, ev.args?.url, ev.args?.path].filter(Boolean))];
    if (ev.target && !facts.some(fact => String(fact).includes(ev.target))) facts.push(ev.target);
    if (facts.length) {
      const what = document.createElement("p");
      what.className = "ask__what";
      what.textContent = facts.join("\n");
      card.append(what);
    }
  }
  if (pendingPreview?.length) card.append(detailLines(pendingPreview, "ask__diff"));
  pendingPreview = null;

  const row = document.createElement("div");
  row.className = "ask__row";
  const wider = document.createElement("div");
  wider.className = "ask__wide";
  const keys = [];

  choices.forEach(([value, label, cls, rule]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn " + cls;
    btn.textContent = label;
    if (rule) btn.insertAdjacentHTML("beforeend", ` <code>${esc(rule)}</code>`);
    btn.onclick = () => answerAsk(card, ev.id, value, label + (rule ? " " + rule : ""));
    (cls === "btn--wide" ? wider : row).append(btn);
    keys.push(btn);
  });
  if (wider.childElementCount) row.append(wider);
  if (ev.type === "choice") {
    const other = document.createElement("button");
    other.type = "button";
    other.className = "btn";
    other.textContent = "自己写";
    other.onclick = () => ownAnswer(card, ev.id);
    row.append(other);
    keys.push(other);
  }
  card.append(row);
  if (ev.type === "approve") {
    const scope = document.createElement("p");
    scope.className = "ask__scope";
    scope.textContent = ev.args?.manual_check ?
      ["仅执行一次，工作目录为 " + ev.args.cwd, ev.args.warning].filter(Boolean).join(" · ") :
      "本轮都允许仅适用于当前工具批次";
    card.append(scope);
  }
  body.append(card);
  armAsk(card, keys, danger, ev.id);
  if (follow) keepBottom(true);
  if (away) {
    const cmd = ev.args && ev.args.command ? "\n" + String(ev.args.command) : "";
    notifyUser(danger ? "要你点头（回不去的操作）" : "要你点头", question + cmd);
  }
}

const ARM_AFTER = 600;

function reflectThinking() {
  conversation.toggleAttribute("data-approval", !!pendingAsk);
  $("status-approval").hidden = !pendingAsk;
  updateThinking({ ...thinkingStatus, busy, approval: !!pendingAsk });
}

function armAsk(card, keys, danger, id) {
  dropAsk();
  keys.slice(0, 9).forEach((btn, n) => {
    btn.insertAdjacentHTML("beforeend", `<kbd class="btn__key" aria-hidden="true">${n + 1}</kbd>`);
  });
  const ask = { id, card, keys, generation: connectionGeneration, from: Date.now(), timer: 0 };
  card.dataset.state = "pending";
  ask.timer = setTimeout(() => {
    if (pendingAsk !== ask) return;
    card.dataset.armed = "1";
    keys.slice(0, 9).forEach((btn, n) => btn.setAttribute("aria-keyshortcuts", String(n + 1)));
  }, danger ? 1200 : ARM_AFTER);
  pendingAsk = ask;
  reflectThinking();
  if (waitFrom) drawWait();
  else setDot("risk", "待确认");
}

function dropAsk(state = "ended") {
  if (!pendingAsk) return;
  const { card, keys, timer } = pendingAsk;
  clearTimeout(timer);
  delete card.dataset.armed;
  card.dataset.state = state;
  card.removeAttribute("aria-busy");
  keys.forEach(btn => btn.removeAttribute("aria-keyshortcuts"));
  card.querySelectorAll("button, input").forEach(control => { control.disabled = true; });
  if (state === "ended") {
    card.querySelector(".ask__error")?.remove();
    const ended = document.createElement("p");
    ended.className = "ask__answer";
    ended.textContent = "确认请求已结束";
    card.querySelector(".ask__row")?.replaceWith(ended);
    card.querySelector(".ask__own")?.remove();
  }
  card.classList.add("ask--done");
  pendingAsk = null;
  reflectThinking();
  if (online && !busy) setDot("ready", "就绪");
}

function answerAsk(card, id, value, shown) {
  const ask = pendingAsk;
  const current = () => pendingAsk === ask && ask.card === card && ask.id === id
    && ask.generation === connectionGeneration && card.isConnected;
  if (!ask || pathSwitch || !current() || card.dataset.state !== "pending") return;
  const controls = card.querySelectorAll("button, input");
  const previous = document.activeElement;
  const sending = on => {
    card.dataset.state = on ? "sending" : "pending";
    card.toggleAttribute("aria-busy", on);
    if (on) card.setAttribute("aria-busy", "true");
    for (const control of controls) control.disabled = on;
  };
  const failed = error => {
    if (!current() || card.dataset.state !== "sending") return;
    sending(false);
    const notice = document.createElement("p");
    notice.className = "ask__error";
    notice.setAttribute("role", "alert");
    notice.textContent = "答复未送出，可以重试：" + error.message;
    card.append(notice);
    if (card.contains(previous)) previous.focus();
  };
  card.querySelector(".ask__error")?.remove();
  sending(true);
  if (!send({ op: "reply", id, value }, failed, () => {
    if (!current() || card.dataset.state !== "sending") return;
    dropAsk("answered");
    card.querySelector(".ask__own")?.remove();
    const answer = receipt(shown);
    card.querySelector(".ask__row")?.replaceWith(answer);
    if (card.dataset.approval) {
      const record = document.createElement("details");
      const header = document.createElement("summary");
      const label = document.createElement("span");
      const fact = card.querySelector(".ask__what")?.textContent;
      label.textContent = card.querySelector(".ask__q span").textContent +
        (fact ? " · " + fact : "");
      header.append(label, answer);
      record.append(header, ...card.children);
      card.append(record);
    }
    if (card.contains(previous) || document.activeElement === document.body) inputEl.focus();
    drawWait();
  })) failed(new Error("未连接到 Agent"));
}

function receipt(text) {
  const p = document.createElement("p");
  p.className = "ask__answer";
  p.setAttribute("role", "status");
  p.innerHTML = '<svg class="ask__tick" viewBox="0 0 12 12" aria-hidden="true">'
    + '<path d="M2 6.5 5 9.5 10 3"/></svg>';
  p.append("已回答：" + text);
  return p;
}

function ownAnswer(card, id) {
  let own = card.querySelector(".ask__own");
  if (!own) {
    own = document.createElement("form");
    own.className = "ask__own";
    own.innerHTML = '<input class="ask__own-box" type="text" spellcheck="false" autocomplete="off"'
      + ' placeholder="写你想说的…" aria-label="自己写的回答">'
      + '<button class="btn btn--primary" type="submit">发送</button>';
    const box = own.querySelector("input");
    own.onsubmit = (e) => {
      e.preventDefault();
      const said = box.value.trim();
      if (said) answerAsk(card, id, said, said);
      else box.focus();
    };
    box.onkeydown = (e) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      own.remove();
      inputEl.focus();
    };
    card.querySelector(".ask__row").after(own);
  }
  own.querySelector("input").focus();
}

let term = null;
let fit = null;
let termOn = false;

const ANSI_KEYS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"];
const ANSI = {
  dark: ["#A1A1A6", "#FF9398", "#56D38A", "#E4AE76", "#5C98FF", "#D8AFE9", "#76D8E7", "#EDEDED",
    "#C2C2C8", "#FFB3B7", "#89D9A6", "#F0C89A", "#9BBCFF", "#E6C8F3", "#9BE7F1", "#FFFFFF"],
  light: ["#5C5C63", "#A8242E", "#157347", "#986029", "#2563EB", "#654976", "#1D6B7A", "#26262A",
    "#404046", "#8C1D26", "#0E5A36", "#7A4C1F", "#1D4ED8", "#503460", "#145360", "#0D0D0D"],
};

function termTheme() {
  const css = getComputedStyle(document.documentElement);
  const color = token => css.getPropertyValue(token).trim();
  const slots = ANSI[document.documentElement.dataset.theme];
  return {
    ...Object.fromEntries(ANSI_KEYS.map((key, i) => [key, slots[i]])),
    background: color("--floor"), foreground: color("--text"), cursor: color("--accent"),
    cursorAccent: color("--on"), selectionBackground: color("--selection"),
  };
}

function startTerm() {
  if (!term || !deskNow || pathSwitch) return;
  DESKTOP.core.invoke("term_start", { cwd: deskNow, cols: term.cols, rows: term.rows })
    .catch(error => term.write("\r\n终端无法启动：" + error.message + "\r\n"));
}

function openTerm() {
  if (term) return;
  const css = getComputedStyle(document.body);
  term = new Terminal({
    fontFamily: css.getPropertyValue("--font-mono").trim() || "monospace",
    fontSize: 12,
    lineHeight: 1.35,
    cursorBlink: false,
    minimumContrastRatio: 4.5,
    theme: termTheme(),
    scrollback: 5000,
  });
  fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($("term-body"));
  fit.fit();
  term.onData((data) => DESKTOP.core.invoke("term_write", { data }).catch(() => {}));
  term.onResize(({ cols, rows }) =>
    DESKTOP.core.invoke("term_resize", { cols, rows }).catch(() => {}));
  DESKTOP.event.listen("feiyu://term", e => { if (!pathSwitch?.started) term.write(e.payload); });
  startTerm();
  new ResizeObserver(refitTerminal).observe($("term-body"));
}

let fitFrame = 0;
function refitTerminal() {
  if (!termOn || fitFrame) return;
  fitFrame = requestAnimationFrame(() => {
    fitFrame = 0;
    if (termOn) fit.fit();
  });
}
window.addEventListener("resize", refitTerminal);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refitTerminal(); });

function showTerm(on) {
  if (!DESKTOP || on === termOn) return;
  const wasFocused = $("term").contains(document.activeElement);
  termOn = on;
  $("term").hidden = !on;
  $("act-term").setAttribute("aria-pressed", String(on));
  conversation.toggleAttribute("data-terminal", on);
  syncHello();
  if (!on) { if (wasFocused) $("act-term").focus(); return; }
  if (shelfOpen()) showShelf(false);
  if (passOpen()) showBiscuitPass(false);
  closeMenus();
  openTerm();
  refitTerminal();
  requestAnimationFrame(() => { if (termOn) term.focus(); });
}

$("act-term").onclick = () => showTerm(!termOn);
$("term-close").onclick = () => { showTerm(false); $("act-term").focus(); };

const shelf = { tab: "models", find: "", pick: {}, want: "",
                data: { general: [], skills: [], tools: [], mcp: [], profiles: [] },
                bodies: {}, got: false, draft: {} };

const MODEL_SETTINGS = [
  { name: "模型与订阅", view: "hub" },
  { name: "官方客户端", view: "clients" },
];
const FILTERED_SETTINGS = new Set(["skills", "tools", "mcp"]);
const connectionHost = document.createElement("div");
connectionHost.className = "connection-detail";
let connectionView = null;

function showConnectionView(view) {
  if (view === connectionView) return;
  connectionView = view;
  studio?.showConnections(view ? connectionHost : null, view);
}

function shelfOpen() { return !$("shelf").hidden; }

function showShelf(on) {
  if (on === shelfOpen()) return;
  if (on) {
    showBiscuitPass(false);
    closeMenus();
  }
  conversation.hidden = on;
  $("shelf").hidden = !on;
  if (on) {
    delete $("shelf-pane").parentElement.dataset.detail;
    if (shelf.tab === "models") shelf.pick.models = MODEL_SETTINGS[0].name;
  }
  $("nav-shelf").setAttribute("aria-pressed", String(on));
  if (on) {
    if (termOn) showTerm(false);
    if (drawerMode) setSide(false, false);
    send({ op: "catalog" });
    send({ op: "profiles" });
    send({ op: "settings" });
    drawShelf();
    if (shelf.tab === "models") revealDetail($("shelf-pane"));
    if (!document.activeElement.closest("#shelf")) {
      ($("shelf-find").hidden ? $("settings-" + shelf.tab) : $("shelf-find")).focus();
    }
  } else {
    showConnectionView(null);
    inputEl.focus();
  }
}

function shelfRows() {
  const want = shelf.find.trim().toLowerCase();
  const rows = shelf.tab === "general"
    ? SETTINGS.filter((r) => conf || r.local)
        .map((r) => ({ name: r.name, description: r.about, on: true }))
    : shelf.tab === "models" ? MODEL_SETTINGS.map(row => ({ ...row, on: true }))
    : (shelf.data[shelf.tab] || []);
  if (!want) return rows;
  return rows.filter((r) =>
    (r.name + " " + (r.description || "") + " " + (r.source || "")).toLowerCase().includes(want));
}

function drawShelf() {
  $("n-skills").textContent = shelf.data.skills.length || "";
  $("n-tools").textContent = shelf.data.tools.length || "";
  $("n-mcp").textContent = shelf.data.mcp.length || "";
  const FOOT = {
    models: ["", ""],
    general: ["按一下就生效，跟在终端敲那条斜杠命令是同一回事",
              "密钥只进不出：存下之后界面再也读不到它"],
    profiles: ["一份档案就是 ~/.config/feiyu/profiles/ 下的一个 .md",
               "人格设定每一轮都会发给模型，别写太长。换一份立刻生效。"],
  };
  const foot = FOOT[shelf.tab]
    || ["开关记在 ~/.config/feiyu/enabled.json",
        "关掉的东西既不进它的上下文，也调不出来。改动立刻生效。"];
  $("shelf-where").textContent = foot[0];
  $("shelf-hint").textContent = foot[1];
  $("shelf").querySelector(".shelf__foot").hidden = shelf.tab === "models";
  const list = $("shelf-list");
  const previousRow = list.contains(document.activeElement) ? document.activeElement.closest("[data-setting]")?.dataset.setting : "";
  list.textContent = "";
  const rows = shelfRows();
  if (!rows.length) {
    const li = document.createElement("li");
    li.className = "shelf__empty";
    li.textContent = !shelf.got ? "读取中…"
      : shelf.find ? "没有对得上的" : emptyWord(shelf.tab);
    list.append(li);
    showConnectionView(null);
    $("shelf-pane").textContent = "";
    return;
  }
  if (shelf.want && rows.some((r) => r.name === shelf.want)) {
    shelf.pick[shelf.tab] = shelf.want;
    shelf.want = "";
  }
  const picked = shelf.pick[shelf.tab];
  if (!rows.some((r) => r.name === picked)) shelf.pick[shelf.tab] = rows[0].name;
  rows.forEach((row) => {
    const li = document.createElement("li");
    li.className = "shelf__row";
    li.dataset.on = row.on ? "1" : "0";
    li.dataset.setting = row.name;
    li.setAttribute("aria-current", String(row.name === shelf.pick[shelf.tab]));
    const left = document.createElement("div");
    left.innerHTML = `<div class="shelf__name"></div><div class="shelf__meta"></div>`;
    left.querySelector(".shelf__name").textContent = row.name;
    left.querySelector(".shelf__meta").textContent = rowMeta(row);
    if (shelf.tab === "general") {
      const now = document.createElement("span");
      now.className = "shelf__now";
      const spec = SETTINGS.find((r) => r.name === row.name);
      now.textContent = spec && (conf || spec.local) ? spec.meta(conf) : "";
      if (now.textContent) now.title = now.textContent;
      li.append(left, now);
    } else if (shelf.tab === "models") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "shelf-model-category";
      button.setAttribute("aria-pressed", li.getAttribute("aria-current"));
      button.textContent = row.name;
      li.classList.add("shelf__row--model");
      li.append(button);
    } else if (shelf.tab === "profiles") {
      const mark = document.createElement("span");
      mark.className = "pick-dot";
      mark.textContent = row.on ? "●" : "";
      li.append(left, mark);
    } else {
      const sw = document.createElement("button");
      sw.className = "sw";
      sw.type = "button";
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", String(!!row.on));
      sw.setAttribute("aria-label", (row.on ? "关掉 " : "打开 ") + row.name);
      if (row.locked) sw.disabled = true;
      sw.onclick = (e) => {
        e.stopPropagation();
        if (row.locked) return;
        send({ op: "toggle", kind: KIND_OF[shelf.tab], name: row.name, on: !row.on });
      };
      li.append(left, sw);
    }
    li.onclick = () => {
      shelf.pick[shelf.tab] = row.name;
      drawShelf();
      revealDetail($("shelf-pane"));
    };
    if (shelf.tab !== "models") activateRow(li);
    list.append(li);
  });
  if (shelf.tab === "profiles" && !shelf.find) {
    const row = newProfileRow();
    activateRow(row);
    list.append(row);
  }
  drawShelfPane(rows.find((r) => r.name === shelf.pick[shelf.tab]));
  if (!$("shelf-pane").querySelector(".shelf__back")) detailBack($("shelf-pane"));
  if (previousRow && document.activeElement === document.body) {
    const old = [...list.children].find(row => row.dataset.setting === previousRow);
    (old?.querySelector(".shelf-model-category") || old)?.focus();
  }
  list.fluidHover?.refresh();
}

function newProfileRow() {
  const li = document.createElement("li");
  li.className = "shelf__row shelf__row--new";
  li.innerHTML = `<div><div class="shelf__name">＋ 新建一份</div>` +
                 `<div class="shelf__meta">起一个新人格</div></div>`;
  li.onclick = () => {
    li.innerHTML = `<input class="newname" placeholder="档案名字，回车确认…"` +
                   ` spellcheck="false" autocomplete="off">`;
    const box = li.querySelector(".newname");
    box.focus();
    box.onkeydown = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); drawShelf(); return; }
      if (e.key !== "Enter") return;
      const name = box.value.trim();
      if (!name) return drawShelf();
      shelf.pick.profiles = name;
      send({ op: "profile", action: "save", name,
             body: "你是……（在这里写这份人格：它是谁、怎么说话、什么不做）" });
    };
    box.onblur = () => { if (li.isConnected) drawShelf(); };
  };
  return li;
}

const KIND_OF = { skills: "skill", tools: "tool", mcp: "mcp" };

const THEMES = [
  { key: "light", label: "浅色", about: "纯白底色、高对比黑字" },
  { key: "dark", label: "深色", about: "纯黑底色、低眩光高对比" },
  { key: "system", label: "跟随系统", about: "随系统自动切换浅色与深色" },
];
function theme() { return window.BiscuitTheme.preference; }
function setTheme(name) { window.BiscuitTheme.set(name); }
window.addEventListener("biscuit:theme", () => {
  if (term) term.options.theme = termTheme();
  if (shelfOpen()) drawShelf();
});

function revealDetail(pane) {
  pane.parentElement.dataset.detail = "";
  const back = pane.querySelector(".shelf__back");
  if (back?.getClientRects().length) back.focus();
}

function detailBack(pane) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "shelf__back";
  button.textContent = "← 返回列表";
  button.onclick = () => {
    delete pane.parentElement.dataset.detail;
    const row = pane.previousElementSibling.querySelector('[aria-current="true"], [tabindex="0"]');
    (row?.querySelector(".shelf-model-category") || row)?.focus();
  };
  pane.prepend(button);
}

function showTalkSearch(on) {
  const toggle = $("toggle-find");
  toggle.setAttribute("aria-expanded", String(on));
  $("side-find-wrap").hidden = !on;
  if (on) $("find").focus();
  else if ($("find").value) {
    $("find").value = "";
    renderTalks();
  }
}

let conf = null;

const SETTINGS = [
  { key: "theme", name: "外观", local: true,
    meta: () => (THEMES.find((t) => t.key === theme()) || THEMES[0]).label,
    about: "选择浅色、深色，或自动跟随系统外观" },
  { key: "mode", name: "权限模式", meta: (c) => label(c.modes, c.mode),
    about: "它动手之前要不要先问你" },
  { key: "style", name: "回答风格", meta: (c) => label(c.styles, c.style),
    about: "只影响它怎么说话，不换模型" },
  { key: "helper", name: "旁活模型", meta: (c) => c.helper || "跟主模型一样",
    about: "压缩摘要、子 agent、网页提炼用哪条便宜的。省的是这些看不见的开销" },
  { key: "sandbox", name: "bash 沙箱", meta: (c) => c.sandbox.real
      + (c.sandbox.real === c.sandbox.want ? "" : "（想要 " + c.sandbox.want + "）"),
    about: "写是真隔离（内核的 mount namespace）；读只是挖空了几个目录，别当成读也隔离了" },
  { key: "verify", name: "校验命令", meta: (c) => c.verify || "没配",
    about: "它改完文件就自动跑一遍，不过就把报错交给它自己修" },
  { key: "allow", name: "权限规则", meta: (c) => c.allow.length + " 条放行"
      + (c.deny.length ? "、" + c.deny.length + " 条拒绝" : ""),
    about: "命中放行的直接跑不问你。确认时按「永久允许」也会写到这儿" },
  { key: "memory", name: "长期记忆", meta: (c) => c.memory.length + " 条",
    about: "它自己记下来的、跨会话带着的事实。只对这个工作台生效" },
];

function label(rows, key) {
  const hit = (rows || []).find((r) => r.key === key);
  return hit ? hit.label : key;
}

function tune(text) {
  send({ op: "command", text });
}

function pickRow(now, options, onPick) {
  const box = document.createElement("div");
  box.className = "opts";
  options.forEach((o) => {
    const one = document.createElement("button");
    one.type = "button";
    one.className = "opt" + (o.key === now ? " opt--now" : "");
    one.setAttribute("aria-pressed", String(o.key === now));
    one.innerHTML = `<span class="opt__name"></span><span class="opt__about"></span>`;
    one.querySelector(".opt__name").textContent = o.label;
    one.querySelector(".opt__about").textContent = o.about || "";
    one.onclick = () => onPick(o.key);
    box.append(one);
  });
  return box;
}

function drawSetting(pane, key) {
  const c = conf;
  if (key === "theme") {
    const head = document.createElement("h2");
    head.textContent = "外观";
    const lead = document.createElement("p");
    lead.className = "lead";
    lead.textContent = SETTINGS[0].about;
    pane.append(head, lead);
    pane.append(pickRow(theme(), THEMES, (k) => { setTheme(k); drawShelf(); }));
    return;
  }
  const spec = SETTINGS.find((r) => r.key === key) || SETTINGS[0];
  const head = document.createElement("h2");
  head.textContent = spec.name;
  const lead = document.createElement("p");
  lead.className = "lead";
  lead.textContent = spec.about;
  pane.append(head, lead);

  if (key === "mode") {
    pane.append(pickRow(c.mode, c.modes, (k) => tune("/mode " + k)));
  } else if (key === "style") {
    pane.append(pickRow(c.style, c.styles, (k) => tune("/style " + k)));
  } else if (key === "helper") {
    pane.append(pickRow(c.helper || "off",
      [{ key: "off", label: "跟主模型一样", about: "不额外省，也不多一条配置要管" }]
        .concat(c.models.map((m) => ({ key: m, label: m }))),
      (k) => tune("/helper " + k)));
  } else if (key === "sandbox") {
    const about = { off: "不隔离，它能写工作区外面的东西",
                    workspace: "工作区和 /tmp 之外只读", strict: "再加上断网" };
    pane.append(pickRow(c.sandbox.want,
      c.sandbox.levels.map((l) => ({ key: l, label: l, about: about[l] || "" })),
      (k) => tune("/sandbox " + k)));
    if (c.sandbox.why) {
      const why = document.createElement("p");
      why.className = "note";
      why.dataset.level = "warn";
      why.textContent = "实际没生效：" + c.sandbox.why;
      pane.append(why);
    }
  } else if (key === "verify") {
    pane.append(oneLine(c.verify, "比如 npm test 或 .venv/bin/python -m unittest discover",
                        (v) => tune("/verify " + (v || "off"))));
  } else if (key === "allow") {
    pane.append(oneLine("", "加一条，比如 Bash(npm test:*)", (v) => v && tune("/allow " + v)));
    pane.append(ruleList(c.allow, "放行"), ruleList(c.deny, "拒绝"));
  } else if (key === "memory") {
    pane.append(memoryList(c.memory));
  }
}

let models = null;
let savingModel = null;

function mountModelForm(host, name, onClose) {
  const form = modelForm(name, onClose);
  host.replaceChildren(form);
  if (name) form.modelForm.got.base_url.focus();
  return () => {
    form.modelForm.got.key.value = "";
    form.modelForm.invalidate();
    host.replaceChildren();
  };
}

const KEY_FIELDS = [
  ["name", "名称", "在 /model 里显示成这个，不填就用模型 id", "text"],
  ["base_url", "接口地址", "多数接口填到 /v1 就行，留空走官方地址", "text"],
  ["model", "模型 id", "贴上 key 之后点「列出模型」挑一个，也可以直接填", "text"],
  ["key", "API key", "留空 = 不动原来那条", "password"],
  ["max_tokens", "单轮输出上限", "可自动识别，也可填 token 数或留空", "number"],
  ["limit", "上下文上限", "可自动识别，也可填 token 数或留空", "number"],
];

const PRESETS = [
  { name: "OpenRouter", kind: "openai", base: "https://openrouter.ai/api/v1" },
  { name: "DeepSeek", kind: "openai", base: "https://api.deepseek.com" },
  { name: "Kimi", kind: "openai", base: "https://api.moonshot.cn/v1" },
  { name: "通义千问", kind: "openai", base: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { name: "硅基流动", kind: "openai", base: "https://api.siliconflow.cn/v1" },
  { name: "OpenAI", kind: "openai", base: "https://api.openai.com/v1" },
  { name: "Anthropic", kind: "anthropic", base: "" },
];

let modelAsk = 0;

function selectShelfTab(tab) {
  shelf.tab = tab;
  shelf.find = "";
  shelf.want = "";
  $("shelf-find").value = "";
  $("shelf-find").hidden = !FILTERED_SETTINGS.has(tab);
  if (tab === "models") shelf.pick.models = MODEL_SETTINGS[0].name;
  delete $("shelf-pane").parentElement.dataset.detail;
  [...$("shelf-tabs").querySelectorAll(".tab")].forEach(button => {
    const selected = button.dataset.tab === tab;
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
  });
  $("settings-panel").setAttribute("aria-labelledby", "settings-" + tab);
  $("shelf-tabs").fluidHover?.refresh();
}

function openGeneralSetting(name) {
  selectShelfTab("general");
  shelf.want = name;
  shelf.pick.general = name;
  showShelf(true);
  drawShelf();
  revealDetail($("shelf-pane"));
}

function modelForm(editing = "", onClose = () => {}) {
  let modelRows = [];
  const row = models.rows.find((r) => r.name === editing) || {};
  const box = document.createElement("div");
  box.className = "form";
  const head = document.createElement("div");
  head.className = "rules__head";
  head.textContent = "编辑 " + editing;
  if (editing) box.append(head);

  const got = {};
  const hint = document.createElement("span");
  hint.className = "form__hint";
  const picks = document.createElement("ul");
  picks.className = "picks";
  picks.hidden = true;
  const list = document.createElement("button");
  list.type = "button";
  list.className = "act";
  list.textContent = "列出模型";

  const pickKind = document.createElement("select");
  pickKind.className = "line";
  [["openai", "OpenAI 兼容（多数中转站）"], ["anthropic", "Anthropic 官方"]]
    .forEach(([v, t]) => {
      const o = document.createElement("option");
      o.value = v; o.textContent = t;
      if ((row.kind || "openai") === v) o.selected = true;
      pickKind.append(o);
    });
  const order = editing ? ["name", "base_url", "key", "model", "max_tokens", "limit"]
                        : ["base_url", "key", "model", "name", "max_tokens", "limit"];

  if (!editing) {
    const line = document.createElement("div");
    line.className = "form__row";
    line.innerHTML = `<span class="form__name">从哪接</span>`;
    const chips = document.createElement("div");
    chips.className = "presets";
    const mark = () => chips.querySelectorAll(".preset").forEach((b) => {
      const one = PRESETS.find((x) => x.name === b.dataset.name);
      b.setAttribute("aria-pressed", String(!!one && one.base === got.base_url.value.trim()
                                               && one.kind === pickKind.value));
    });
    PRESETS.forEach((one) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "act preset";
      b.dataset.name = one.name;
      b.textContent = one.name;
      b.onclick = () => {
        const changed = got.base_url.value.trim() !== one.base || pickKind.value !== one.kind;
        got.base_url.value = one.base;
        pickKind.value = one.kind;
        if (changed) endpointChanged();
        mark();
        got.key.focus();
      };
      chips.append(b);
    });
    line.append(chips);
    box.append(line);
    box.markPresets = mark;
  }

  order.forEach((key) => {
    const [, label, hintText, type] = KEY_FIELDS.find(([k]) => k === key);
    const line = document.createElement("label");
    line.className = "form__row";
    line.innerHTML = `<span class="form__name"></span>`;
    line.querySelector(".form__name").textContent = label;
    const input = document.createElement("input");
    input.className = "line";
    input.type = type === "password" ? "password" : "text";
    input.value = key === "key" ? "" : (row[key] ?? "");
    input.placeholder = key !== "key" ? hintText
      : row.has_key ? "已设置，留空就不动" : editing ? hintText : "贴上那一家给你的 key";
    input.spellcheck = false;
    if (key === "name" && editing) input.readOnly = true;
    if (key === "key") input.autocomplete = "off";
    got[key] = input;
    if (key === "model") {
      const field = document.createElement("div");
      field.className = "field-with";
      field.append(input, list);
      line.append(field, picks, hint);
      input.oninput = () => refreshPicks();
    } else {
      line.append(input);
    }
    box.append(line);
  });

  let request = null;
  const invalidate = () => {
    request = null;
    modelRows = [];
    picks.replaceChildren();
    picks.hidden = true;
    hint.textContent = "";
    hint.removeAttribute("data-level");
  };
  const endpointChanged = () => {
    got.key.value = "";
    got.key.placeholder = "接口已更改，请重新填写这一家的 key";
    invalidate();
    applyCapabilities();
    if (box.markPresets) box.markPresets();
  };
  const askModels = () => {
    invalidate();
    const base = got.base_url.value.trim();
    const key = got.key.value.trim();
    const kind = pickKind.value;
    const ticket = ++modelAsk;
    request = { ticket, matches: () => base === got.base_url.value.trim()
      && key === got.key.value.trim() && kind === pickKind.value };
    hint.textContent = "正在读取模型清单…";
    send({ op: "model_list", ticket, kind, base_url: base, key, name: editing });
  };
  list.onclick = askModels;
  got.key.addEventListener("input", () => { invalidate(); applyCapabilities(); });
  got.base_url.addEventListener("input", endpointChanged);
  box.modelForm = { got, picks, invalidate, accepts: ticket => request?.ticket === ticket && request.matches(),
    receive(ev) {
      if (!ev.ok) {
        modelRows = [];
        picks.hidden = true;
        hint.dataset.level = "error";
        hint.textContent = String(ev.error || "拉不到模型清单");
        return;
      }
      modelRows = rowsOf(ev.rows).filter(row => typeof row.id === "string");
      hint.removeAttribute("data-level");
      refreshPicks();
    },
  };

  const kind = document.createElement("label");
  kind.className = "form__row";
  kind.innerHTML = `<span class="form__name">接口类型</span>`;
  kind.append(pickKind);
  pickKind.onchange = endpointChanged;
  box.append(kind);
  if (box.markPresets) box.markPresets();

  const sees = document.createElement("label");
  sees.className = "form__row";
  sees.innerHTML = `<span class="form__name">能看图</span>`;
  const seesBox = document.createElement("input");
  seesBox.type = "checkbox";
  seesBox.checked = !!row.vision;
  const seesWhy = document.createElement("span");
  seesWhy.className = "form__hint";
  seesWhy.textContent = "接口提供图像输入能力时自动填写，也可手动调整";
  sees.append(seesBox, seesWhy);
  box.append(sees);

  const fields = { context: got.limit, max_tokens: got.max_tokens, vision: seesBox };
  const saved = new Map();
  const manual = new Set();
  for (const [key, field] of Object.entries(fields)) {
    if (editing && (key === "vision" || field.value !== "")) {
      saved.set(key, key === "vision" ? field.checked : field.value);
    }
    field.addEventListener("input", () => {
      saved.delete(key);
      if (key === "vision" || field.value !== "") manual.add(key);
      else manual.delete(key);
    });
  }
  function applyCapabilities(model) {
    const sameModel = got.model.value.trim() === row.model &&
      got.base_url.value.trim() === row.base_url && pickKind.value === row.kind;
    for (const [key, field] of Object.entries(fields)) {
      if (manual.has(key)) continue;
      const value = sameModel && saved.has(key) ? saved.get(key) : model?.[key];
      if (key === "vision") field.checked = value === true;
      else field.value = value ?? "";
    }
  }
  function refreshPicks() {
    const model = modelRows.find(r => r.id === got.model.value.trim());
    applyCapabilities(model);
    if (model) {
      const reported = Object.keys(fields).filter(k => model[k] != null)
        .map(k => ({context: "上下文", max_tokens: "输出上限", vision: "图像输入"})[k]);
      hint.textContent = reported.length ? "接口已报告：" + reported.join("、") : "接口只返回了模型 ID，可留空使用默认上限";
    } else if (modelRows.length) {
      hint.textContent = `已读取 ${modelRows.length} 个模型，点选以填写接口提供的能力`;
    }
    drawPicks(modelRows, picks, got, refreshPicks);
  }

  const price = document.createElement("label");
  price.className = "form__row";
  price.innerHTML = `<span class="form__name">价格</span>`;
  const cells = ["缓存命中", "输入", "输出"].map((hintText, n) => {
    const one = document.createElement("input");
    one.className = "line line--num";
    one.placeholder = hintText;
    one.value = (row.price || [])[n] ?? "";
    one.spellcheck = false;
    return one;
  });
  const priceWhy = document.createElement("span");
  priceWhy.className = "form__hint";
  priceWhy.textContent = "¥ 每百万 token。不填就只显示 token 数，不显示金额";
  price.append(...cells, priceWhy);
  box.append(price);

  const acts = document.createElement("div");
  acts.className = "acts";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "act act--go";
  save.textContent = "保存";
  const saveError = document.createElement("p");
  saveError.hidden = true;
  saveError.className = "form__hint";
  saveError.setAttribute("role", "alert");
  save.onclick = () => {
    invalidate();
    const out = { kind: pickKind.value, vision: seesBox.checked,
                  price: cells.map((c) => c.value.trim()) };
    KEY_FIELDS.forEach(([k]) => { out[k] = got[k].value.trim(); });
    if (editing) out.name = editing;
    else if (!out.name) out.name = out.model.split("/").pop();
    save.disabled = true;
    saveError.hidden = true;
    saveError.textContent = "";
    const current = { name: out.name, done: () => {
      if (!box.isConnected) return;
      got.key.value = "";
      if (editing) onClose();
      else {
        for (const key of ["model", "name", "limit", "max_tokens"]) got[key].value = "";
        save.disabled = false;
        saveError.setAttribute("role", "status");
        saveError.textContent = "已保存";
        saveError.hidden = false;
      }
    }, fail: message => {
      save.disabled = false;
      saveError.setAttribute("role", "alert");
      saveError.textContent = message;
      saveError.hidden = false;
    }};
    savingModel = current;
    if (!send({ op: "key", row: out }, error => {
      if (savingModel === current) savingModel = null;
      current.fail(error.message);
    })) {
      savingModel = null;
      current.fail("未连接到 Agent");
    }
  };
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "act";
  cancel.textContent = "取消";
  cancel.onclick = onClose;
  acts.append(save);
  if (editing) acts.append(cancel);
  box.append(acts, saveError);
  return box;
}

const PICKS_SHOWN = 100;

function drawPicks(modelRows, picks, got, refreshPicks) {
  const want = got.model.value.trim().toLowerCase();
  const keep = modelRows.filter((r) => !want || r.id.toLowerCase().includes(want));
  picks.textContent = "";
  picks.hidden = !modelRows.length;
  keep.slice(0, PICKS_SHOWN).forEach((r) => {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("aria-current", String(r.id === got.model.value.trim()));
    b.innerHTML = `<span></span>` + (r.context ? `<small>${Math.round(r.context / 1000)}k</small>` : "");
    b.firstChild.textContent = r.id;
    b.onclick = () => {
      got.model.value = r.id;
      if (!got.name.readOnly && !got.name.value.trim()) got.name.value = r.id.split("/").pop();
      refreshPicks();
    };
    li.append(b);
    picks.append(li);
  });
  if (!keep.length || keep.length > PICKS_SHOWN) {
    const li = document.createElement("li");
    li.className = "picks__more";
    li.textContent = !keep.length ? "没有对得上的 —— 照你填的存也行"
      : `一共 ${keep.length} 个，打几个字筛一下`;
    picks.append(li);
  }
}

function gotModelList(ev) {
  const form = [...$("shelf-pane").querySelectorAll(".form")]
    .find(node => node.modelForm?.accepts(ev.ticket));
  form?.modelForm.receive(ev);
}

function oneLine(value, hint, onSave) {
  const wrap = document.createElement("div");
  wrap.className = "acts";
  const box = document.createElement("input");
  box.className = "line";
  box.value = value || "";
  box.placeholder = hint;
  box.spellcheck = false;
  const save = document.createElement("button");
  save.type = "button";
  save.className = "act";
  save.textContent = "保存";
  save.onclick = () => onSave(box.value.trim());
  box.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); onSave(box.value.trim()); }
  };
  wrap.append(box, save);
  return wrap;
}

function ruleList(rows, what) {
  const box = document.createElement("div");
  box.className = "rules";
  const head = document.createElement("div");
  head.className = "rules__head";
  head.textContent = what + "（" + rows.length + "）";
  box.append(head);
  rows.forEach((r) => {
    const one = document.createElement("div");
    one.className = "rules__one";
    one.textContent = r;
    box.append(one);
  });
  return box;
}

function memoryList(rows) {
  const box = document.createElement("div");
  box.className = "rules";
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "rules__one";
    empty.textContent = "这个工作台还没记住任何东西。";
    box.append(empty);
    return box;
  }
  rows.forEach((r, n) => {
    const one = document.createElement("div");
    one.className = "rules__one rules__one--memo";
    one.innerHTML = `<span class="rules__when"></span><span class="rules__text"></span>`;
    one.querySelector(".rules__when").textContent = r.when;
    one.querySelector(".rules__text").textContent = r.text;
    const gone = document.createElement("button");
    gone.type = "button";
    gone.className = "act act--gone";
    gone.textContent = "删掉";
    gone.onclick = () => confirmDelete("删除这条长期记忆？", () => tune("/memory forget " + (n + 1)));
    one.append(gone);
    box.append(one);
  });
  return box;
}

function emptyWord(tab) {
  if (tab === "general") return "读取中…";
  if (tab === "skills") return "还没有技能。一份技能就是一个 .md，放 ~/.config/feiyu/skills/ 下。";
  if (tab === "mcp") return "还没接 MCP 服务器。写 ~/.config/feiyu/mcp.json，改完要重启。";
  if (tab === "profiles") return "还没有配置档案。按下面的「新建一份」起一个。";
  return "一个工具都没有";
}

function rowMeta(row) {
  if (shelf.tab === "general") return "";
  if (shelf.tab === "skills") {
    const pack = (row.extras || []).length;
    return pack ? `${row.source} · 包（${pack} 个附属文件）` : (row.source || "");
  }
  if (shelf.tab === "profiles") return (row.on ? "在用 · " : "") + (row.model || "跟随当前模型");
  if (shelf.tab === "mcp") return row.error ? "起不来" : (row.tools.length + " 个工具");
  return row.locked ? (row.label || "") + " · 常开" : (row.label || "");
}

function drawShelfPane(row) {
  const pane = $("shelf-pane");
  if (shelf.tab === "models" && row) {
    if (!pane.contains(connectionHost)) pane.replaceChildren(connectionHost);
    showConnectionView(row.view);
    return;
  }
  showConnectionView(null);
  pane.textContent = "";
  if (!row) return;
  if (shelf.tab === "general") {
    const spec = SETTINGS.find((r) => r.name === row.name);
    if (spec && (conf || spec.local)) drawSetting(pane, spec.key);
    return;
  }
  const head = document.createElement("h2");
  head.textContent = row.name;
  pane.append(head);
  const words = row.error || row.description || "";
  if (words) {
    const lead = document.createElement("p");
    lead.className = "lead";
    lead.textContent = words;
    pane.append(lead);
  }

  const facts = document.createElement("dl");
  facts.className = "facts";
  const put = (k, v) => {
    if (!v) return;
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    facts.append(dt, dd);
  };
  if (shelf.tab === "profiles") {
    put("状态", row.on ? "正在用" : "没在用");
    put("模型", row.model || "跟随当前模型");
    put("文件", row.path);
    pane.append(facts);
    drawSoul(pane, row);
    return;
  }
  put("状态", row.locked ? "常开（关不掉）" : row.on ? "开着" : "已关");
  if (shelf.tab === "skills") {
    put("来自", row.source);
    put("文件", row.path);
    put("正文", row.chars + " 字");
    put("附属文件", (row.extras || []).join("、"));
  } else if (shelf.tab === "tools") {
    put("规则名", row.label);
    put("参数", (row.args || []).join("、"));
  } else {
    put("工具", String(row.tools.length));
  }
  pane.append(facts);

  if (shelf.tab === "mcp") {
    if (!row.error) {
      const why = document.createElement("p");
      why.className = "lead";
      why.textContent = row.on
        ? "它的工具会挂给模型。关掉只是不挂，进程照旧起着（要不要起写在 mcp.json 里，改了得重启）。"
        : "已关：它的工具不会挂给模型，模型也看不到这台服务器。";
      pane.append(why);
    }
    const box = document.createElement("div");
    box.className = "shelf__body-text";
    box.textContent = row.tools.map((t) => t.name + (t.description ? " — " + t.description : ""))
      .join("\n") || "（这台服务器没报出工具）";
    pane.append(box);
    return;
  }
  if (shelf.tab !== "skills") return;

  const box = document.createElement("div");
  box.className = "shelf__body-text";
  const had = shelf.bodies[row.name];
  box.textContent = had === undefined ? "读正文…" : had;
  pane.append(box);
  if (had === undefined) send({ op: "detail", kind: "skill", name: row.name });
}

function drawSoul(pane, row) {
  const box = document.createElement("textarea");
  box.className = "soul";
  box.spellcheck = false;
  const draft = shelf.draft[row.name];
  const saved = shelf.bodies["档案:" + row.name];
  box.value = draft !== undefined ? draft : (saved === undefined ? "读取中…" : saved);
  box.oninput = () => { shelf.draft[row.name] = box.value; drawActs(); };
  pane.append(box);
  if (saved === undefined) send({ op: "detail", kind: "profile", name: row.name });

  const acts = document.createElement("div");
  acts.className = "acts";
  pane.append(acts);

  function drawActs() {
    acts.textContent = "";
    const dirty = shelf.draft[row.name] !== undefined
      && shelf.draft[row.name] !== shelf.bodies["档案:" + row.name];
    const use = document.createElement("button");
    use.type = "button";
    use.className = "act" + (row.on ? " act--now" : "");
    use.textContent = row.on ? "正在用 · 点这里摘掉" : "用这份";
    use.onclick = () => send({ op: "profile", action: row.on ? "off" : "use", name: row.name });
    const save = document.createElement("button");
    save.type = "button";
    save.className = "act";
    save.textContent = "保存";
    save.disabled = !dirty;
    save.onclick = () => {
      const body = shelf.draft[row.name] ?? "";
      shelf.bodies["档案:" + row.name] = body;
      delete shelf.draft[row.name];
      send({ op: "profile", action: "save", name: row.name, body });
    };
    const said = document.createElement("span");
    said.className = "acts__said";
    said.textContent = dirty ? "有没保存的改动" : "";
    const gone = document.createElement("button");
    gone.type = "button";
    gone.className = "act act--gone";
    gone.textContent = "删掉";
    gone.onclick = () => confirmDelete(`删除档案「${row.name}」？`, () => {
      send({ op: "profile", action: "delete", name: row.name });
    });
    acts.append(use, save, said, gone);
  }
  drawActs();
}

$("nav-shelf").onclick = () => showShelf(!shelfOpen());
$("shelf-find").oninput = (e) => { shelf.find = e.target.value; drawShelf(); };
$("shelf-tabs").onclick = (e) => {
  const tab = e.target.closest(".tab");
  if (!tab) return;
  selectShelfTab(tab.dataset.tab);
  drawShelf();
};

$("shelf-tabs").onkeydown = event => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const tabs = [...$("shelf-tabs").querySelectorAll(".tab")];
  const current = tabs.indexOf(event.target);
  if (current < 0) return;
  event.preventDefault();
  const step = event.key === "ArrowLeft" ? -1 : 1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 :
    (current + step + tabs.length) % tabs.length;
  tabs[next].click();
  tabs[next].focus();
};

const DESK_KEY = "feiyu.desks";
const DESK_MAX = 8;

function desks() {
  try { return JSON.parse(localStorage.getItem(DESK_KEY) || "[]"); } catch { return []; }
}

function rememberDesk(path) {
  if (!path) return;
  const list = [path, ...desks().filter((p) => p !== path)].slice(0, DESK_MAX);
  try { localStorage.setItem(DESK_KEY, JSON.stringify(list)); } catch { /* 无痕窗口 */ }
}

let deskNow = "";
let pathSwitch;

function setDesk(path) {
  if (deskNow !== (path || "")) {
    talkOrganization = readTalkOrganization(path);
    allTalks = [];
    currentTalk = pendingTopic = null;
    renderTalks();
  }
  deskNow = path || "";
  $("new-section").disabled = !deskNow;
  document.dispatchEvent(new CustomEvent("feiyu:workspace", { detail: deskNow }));
  $("desk-path").textContent = path ? (String(path).split(/[\\/]/).filter(Boolean).at(-1) || path) : "—";
  $("desk-path").title = path || "";
  $("desk").setAttribute("aria-label", path ? "切换工作台 · " + $("desk-path").textContent : "切换工作台");
  $("s-cwd").textContent = path || "—";
  $("s-cwd").title = path || "";
  const current = thinkingStatus.workspace === deskNow ? thinkingStatus : null;
  if (DESKTOP && (!path || (current?.needs_project ?? HOME_DIR.test(path)))) document.body.dataset.needDesk = "1";
  else delete document.body.dataset.needDesk;
  studio?.update({ workspace: deskNow, needDesk: !!document.body.dataset.needDesk, ...(current ? { status: current } : {}) });
  rememberDesk(path);
}

const HOME_DIR = /^(\/home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\\Users\\[^\\]+)[\\/]?$/;

function drawDesks() {
  const list = $("desks");
  list.replaceChildren();
  if (document.body.dataset.needDesk) {
    const hint = document.createElement("li");
    hint.className = "hint";
    hint.textContent = "当前工作台是家目录，建议选择项目文件夹";
    list.append(hint);
  }
  for (const path of desks()) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = shortPath(path);
    button.title = path;
    if (path === deskNow) button.setAttribute("aria-current", "true");
    button.onclick = () => goDesk(path);
    item.append(button);
    list.append(item);
  }
  const item = document.createElement("li");
  item.innerHTML = '<button type="button" data-pick>选择文件夹…</button>';
  item.firstElementChild.onclick = pickDesk;
  list.append(item);
}

function showDesks(on, focus = false) {
  if (on) {
    closeMenus();
    drawDesks();
  }
  $("desks").hidden = !on;
  $("desk").setAttribute("aria-expanded", String(on));
  if (focus) (on ? $("desks").querySelector("button") : $("desk")).focus();
}

function resetDeskView() {
  pendingTopic = null;
  connectionGeneration++;
  interruptedTurn = false;
  busy = false;
  syncSubmit();
  thinkingStatus = {};
  updateThinking();
  cancelAnimationFrame(streamFrame);
  streamFrame = 0;
  progress.clear();
  forming = null;
  clearPreparing();
  closeSaying();
  stopWait();
  deferredMarkdown.clear();
  seenAsk.clear();
  $("s-cost").textContent = $("s-mode").textContent = "—";
  $("s-ctx").textContent = "上下文 —";
  for (const id of ["s-ctx", "s-cost", "s-mode"]) {
    $(id).removeAttribute("title");
    $(id).removeAttribute("style");
  }
  drawCredits(null);
  document.body.removeAttribute("data-auto-mode");
  pendingPreview = null;
  toolBlocks.clear();
  toolSeen.clear();
  agentBrand = false;
  streamEl.replaceChildren();
  followLatest(true);
  dropUnread();
  syncHello();
  clips = [];
  drawClips();
  boots.clear();
  $("s-boot").hidden = true;
  $("s-boot-sep").hidden = true;
}

async function goDesk(path) {
  showDesks(false, true);
  if (!DESKTOP || path === deskNow || pathSwitch) return;
  const transition = { started: false, events: [] };
  pathSwitch = transition;
  syncSubmit();
  document.dispatchEvent(new Event("feiyu:workspace-pending"));
  sayOnce("off", "正在换工作台…");
  try {
    const now = await DESKTOP.core.invoke("switch", { dir: path });
    resetDeskView();
    setDesk(now);
    pathSwitch = undefined;
    if (term) term.write("\x1bc", startTerm);
    hello();
    for (const raw of transition.events) inbound(raw);
  } catch (error) {
    pathSwitch = undefined;
    syncSubmit();
    document.dispatchEvent(new Event("feiyu:workspace-stable"));
    sayOnce(online ? "ready" : "off", "换不过去：" + error.message);
  }
}

async function pickDesk() {
  if (!DESKTOP) return;
  showDesks(false, true);
  try {
    const dir = await DESKTOP.dialog.open({ directory: true, multiple: false, title: "选一个工作台" });
    if (dir) await goDesk(dir);
  } catch (error) { sayOnce("off", error.message); }
}

$("desk").onclick = () => showDesks($("desks").hidden, true);
document.addEventListener("pointerdown", event => {
  if (!$("desks").hidden && !event.target.closest(".workspace-menu")) showDesks(false);
});

const PIN_KEY = "feiyu.pinned";
const SIDE_KEY = "feiyu.side";
const TALK_ORGANIZATION_KEY = "feiyu.talk-organization:";
const TALK_NAME_MAX = $("talk-name-input").maxLength;

function pinned() {
  try { return new Set(JSON.parse(localStorage.getItem(PIN_KEY) || "[]")); }
  catch { return new Set(); }
}

function setPinned(set) {
  try { localStorage.setItem(PIN_KEY, JSON.stringify([...set])); } catch { /* 无痕窗口 */ }
}

let allTalks = [];
let currentTalk = null;
let pendingTopic = null;
let talkOrganization = readTalkOrganization();
let talkActionTrigger = null;

function readTalkOrganization(path) {
  let saved;
  try { saved = path && JSON.parse(localStorage.getItem(TALK_ORGANIZATION_KEY + path)); } catch {}
  const entries = value => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : [];
  const validName = value => typeof value === "string" && value.trim() && value.length <= TALK_NAME_MAX;
  const sections = new Map(entries(saved?.sections).filter(([id, name]) => /^topic-[\w-]+$/.test(id) && validName(name)));
  const collapsed = new Set(Array.isArray(saved?.collapsed) ? saved.collapsed.filter(id =>
    id === "pinned" || id === "recent" || sections.has(id)) : []);
  return {
    sections, collapsed,
    membership: new Map(entries(saved?.membership).filter(([, id]) => sections.has(id))),
    titles: new Map(entries(saved?.titles).filter(([, title]) => validName(title))),
    draft: typeof saved?.draft?.talk === "string" && sections.has(saved.draft.section) ? saved.draft : null,
  };
}

function saveTalkOrganization() {
  if (!deskNow) return;
  const { sections, collapsed, membership, titles, draft } = talkOrganization;
  try {
    localStorage.setItem(TALK_ORGANIZATION_KEY + deskNow, JSON.stringify({
      sections: Object.fromEntries(sections), collapsed: [...collapsed],
      membership: Object.fromEntries(membership), titles: Object.fromEntries(titles), draft,
    }));
  } catch { /* Storage is optional. */ }
}

function drawTalks(rows, current, newRequest) {
  let created = null;
  if (pendingTopic && pendingTopic.request === newRequest) {
    created = { talk: current, section: pendingTopic.section };
    pendingTopic = null;
  }
  const ids = new Set(rows.map(row => row.id));
  const { membership, titles, draft } = talkOrganization;
  let currentDraft = null;
  let changed = false;
  // Keep a draft across renderer reloads. Promote it when a saved row appears.
  for (const assignment of [draft, created]) {
    if (!assignment) continue;
    if (ids.has(assignment.talk)) {
      membership.set(assignment.talk, assignment.section);
      changed = true;
    } else if (assignment.talk === current) currentDraft = assignment;
  }
  talkOrganization.draft = currentDraft;
  const pins = pinned();
  let pinsChanged = false;
  for (const row of allTalks) {
    if (ids.has(row.id)) continue;
    changed = membership.delete(row.id) || changed;
    changed = titles.delete(row.id) || changed;
    pinsChanged = pins.delete(row.id) || pinsChanged;
  }
  if (changed || draft !== currentDraft) saveTalkOrganization();
  if (pinsChanged) setPinned(pins);
  allTalks = rows;
  currentTalk = current;
  renderTalks();
}

function talkTitle(row) {
  return talkOrganization.titles.get(row.id) || row.title || "";
}

function talkFocusKey(button) {
  return button?.dataset.talkFocus;
}

function findTalkFocus(key) {
  if (key) return $("side-talks").querySelector(`[data-talk-focus="${CSS.escape(key)}"]`);
}

function renderTalks() {
  const focused = talkFocusKey(talkActionTrigger || document.activeElement);
  closeTalkActions();
  const needle = $("find").value.trim().toLowerCase();
  const { sections, membership } = talkOrganization;
  const matchingSections = new Set([...sections].filter(([, name]) => name.toLowerCase().includes(needle)).map(([id]) => id));
  const pins = pinned();
  const groups = new Map([["pinned", []], ["recent", []], ...[...sections.keys()].map(id => [id, []])]);
  for (const row of allTalks) {
    const section = membership.get(row.id);
    if (needle && !matchingSections.has(section) && ![talkTitle(row), row.title || ""].some(title => title.toLowerCase().includes(needle))) continue;
    groups.get(pins.has(row.id) ? "pinned" : section || "recent").push(row);
  }
  const top = groups.get("pinned");
  const rest = groups.get("recent");
  drawTalkGroup($("group-pinned"), $("pinned"), "pinned", "已置顶", top, !!needle, !!top.length);
  drawTalkGroup($("group-recent"), $("talks"), "recent", "最近", rest, !!needle, !!rest.length || (!needle && !!sections.size));
  const topics = document.createDocumentFragment();
  for (const [id, name] of sections) {
    const rows = groups.get(id);
    if (needle && !matchingSections.has(id) && !rows.length) continue;
    const group = document.createElement("div");
    const list = document.createElement("ul");
    group.className = "group";
    group.dataset.topic = id;
    list.id = id;
    list.className = "talks";
    drawTalkGroup(group, list, id, name, rows, !!needle, true);
    topics.append(group);
  }
  $("topic-sections").replaceChildren(topics);
  $("talk-search-empty").hidden = !needle || !!(top.length || rest.length || $("topic-sections").childElementCount);
  findTalkFocus(focused)?.focus();
}

function drawTalkGroup(group, list, id, name, rows, searching, visible) {
  group.hidden = !visible;
  const topic = talkOrganization.sections.has(id);
  const expanded = searching || !talkOrganization.collapsed.has(id);
  const head = document.createElement("div");
  head.className = "talk-group__head";
  head.innerHTML = `<button type="button" class="talk-group__toggle" aria-controls="${list.id}">
    <span class="talk-group__name"></span><svg class="talk-group__chevron icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>
    <span class="talk-group__dot" hidden></span></button>`;
  const toggle = head.firstElementChild;
  toggle.dataset.talkFocus = `toggle:${id}`;
  toggle.setAttribute("aria-expanded", String(expanded));
  if (searching) toggle.setAttribute("aria-disabled", "true");
  toggle.querySelector(".talk-group__name").textContent = name;
  const active = rows.some(row => row.id === currentTalk) || (topic && talkOrganization.draft?.section === id);
  if (!expanded && active) {
    toggle.querySelector(".talk-group__dot").hidden = false;
    toggle.setAttribute("aria-description", "包含当前会话");
  }
  toggle.onclick = () => {
    if (searching) return;
    if (expanded) talkOrganization.collapsed.add(id);
    else talkOrganization.collapsed.delete(id);
    saveTalkOrganization();
    renderTalks();
  };
  if (topic) {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "talk-group__action";
    add.setAttribute("aria-label", `在「${name}」新建会话`);
    add.dataset.talkFocus = `new:${id}`;
    add.innerHTML = '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>';
    add.onclick = () => startTalk(id);
    const more = document.createElement("button");
    more.type = "button";
    more.className = "talk-group__action";
    more.textContent = "…";
    more.setAttribute("aria-label", "分区操作");
    more.dataset.talkFocus = `more:${id}`;
    setupTalkActions(more, () => [
      ["重命名分区", () => editSection(id, more)],
      ["删除分区", () => confirmDelete(`删除分区「${name}」？其中的会话将移到最近。`, () => deleteSection(id),
        deleted => deleted ? $("new-section") : findTalkFocus(talkFocusKey(more)))],
    ]);
    head.append(add, more);
  }
  list.hidden = !expanded;
  if (id === "recent") drawRecentTalks(list, rows);
  else list.replaceChildren(...rows.map(row => talkRow(row, id === "pinned")));
  if (topic && !rows.length) {
    const empty = document.createElement("li");
    empty.className = "side__empty";
    empty.textContent = "暂无会话";
    list.append(empty);
  }
  group.querySelector(".talk-group__head")?.remove();
  group.prepend(head);
  if (!list.parentNode) group.append(list);
  list.fluidHover?.refresh();
}

function drawRecentTalks(list, talks) {
  const now = new Date();
  const today = sessionDay(now);
  now.setDate(now.getDate() - 1);
  const yesterday = sessionDay(now);
  const groups = new Map([["今天", []], ["昨天", []], ["更早", []]]);
  for (const row of talks) {
    const day = String(row.when || "").split(" ")[0];
    groups.get(day === today ? "今天" : day === yesterday ? "昨天" : "更早").push(row);
  }
  const fragment = document.createDocumentFragment();
  for (const [label, rows] of groups) {
    if (!rows.length) continue;
    const heading = document.createElement("li");
    heading.className = "group__head";
    heading.textContent = label;
    fragment.append(heading);
    for (const row of rows) fragment.append(talkRow(row));
  }
  list.replaceChildren(fragment);
}

function sessionDay(date) {
  return [date.getMonth() + 1, date.getDate()].map(value => String(value).padStart(2, "0")).join("-");
}

function shortWhen(when) {
  const [day, hour] = String(when || "").split(" ");
  return day === sessionDay(new Date()) && hour ? hour : day || "";
}

function talkRow(row, isPinned = false) {
  const li = document.createElement("li");
  li.className = "talk";

  li.setAttribute("aria-current", row.id === currentTalk ? "true" : "false");
  li.title = `${row.when} · ${row.count} 条`;
  const pinIcon = '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3h4l-.5 4 2 2H4.5l2-2zM8 9v4"/></svg>';
  li.innerHTML = `<button type="button" class="talk__main">${isPinned ? pinIcon : ""}
    <span class="talk__title">${esc(talkTitle(row))}</span></button><span class="talk__meta">${esc(shortWhen(row.when))}</span>
    <button type="button" class="talk__x" aria-label="会话操作">…</button>`;
  const pin = () => {
    const pins = pinned();
    pins.has(row.id) ? pins.delete(row.id) : pins.add(row.id);
    setPinned(pins);
    renderTalks();
  };
  const open = li.querySelector(".talk__main");
  open.dataset.talkFocus = `talk:${row.id}`;
  open.onclick = event => {
    if (event.shiftKey) return pin();
    pendingTopic = null;
    if (drawerMode) setSide(false, false);
    send({ op: "open", id: row.id });
  };
  const more = li.querySelector(".talk__x");
  more.dataset.talkFocus = `talk-more:${row.id}`;
  setupTalkActions(more, () => {
    const section = talkOrganization.membership.get(row.id);
    const options = [[isPinned ? "取消置顶" : "置顶", pin], ["重命名", () => renameTalk(row, more)]];
    for (const [id, name] of talkOrganization.sections) {
      if (id !== section) options.push([`移到「${name}」`, () => moveTalk(row.id, id)]);
    }
    if (section) options.push(["移出分区", () => moveTalk(row.id)]);
    options.push(["移到新分区…", () => editSection(null, more, row.id)]);
    options.push(["删除", () => confirmDelete(`删掉「${talkTitle(row)}」？`, () => send({ op: "delete", id: row.id }), more)]);
    return options;
  });
  return li;
}

function closeTalkActions() {
  const popup = $("talk-actions");
  if (popup.matches(":popover-open")) popup.hidePopover();
}

$("talk-actions").addEventListener("beforetoggle", event => {
  if (event.newState === "closed") {
    talkActionTrigger?.setAttribute("aria-expanded", "false");
    talkActionTrigger = null;
  }
});

function setupTalkActions(trigger, options) {
  trigger.setAttribute("aria-controls", "talk-actions");
  trigger.setAttribute("aria-expanded", "false");
  trigger.onclick = () => {
    const wasOpen = talkActionTrigger === trigger;
    closeMenus();
    if (wasOpen) return;
    const popup = $("talk-actions");
    popup.replaceChildren();
    for (const [label, action] of options()) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.onclick = () => {
        closeTalkActions();
        trigger.focus();
        action();
      };
      popup.append(button);
    }
    talkActionTrigger = trigger;
    trigger.setAttribute("aria-expanded", "true");
    popup.showPopover();
    const box = trigger.getBoundingClientRect();
    popup.style.left = Math.max(12, Math.min(innerWidth - popup.offsetWidth - 12, box.right - popup.offsetWidth)) + "px";
    const top = box.bottom + popup.offsetHeight + 16 > innerHeight ? box.top - popup.offsetHeight - 4 : box.bottom + 4;
    popup.style.top = Math.max(12, Math.min(innerHeight - popup.offsetHeight - 12, top)) + "px";
    popup.firstElementChild.focus();
  };
}

function moveTalk(talk, section) {
  const { membership } = talkOrganization;
  if (section) membership.set(talk, section);
  else membership.delete(talk);
  saveTalkOrganization();
  renderTalks();
  if (document.activeElement === document.body) {
    returnFocus(findTalkFocus(`toggle:${section || "recent"}`));
  }
}

function editSection(id, trigger, talk) {
  editTalkName({
    title: id ? "重命名分区" : "新建分区", label: "分区名称",
    value: talkOrganization.sections.get(id) || "",
  }, trigger, name => {
    const section = id || `topic-${crypto.randomUUID()}`;
    talkOrganization.sections.set(section, name);
    if (talk) moveTalk(talk, section);
    else {
      saveTalkOrganization();
      renderTalks();
    }
  });
}

function deleteSection(id) {
  const { sections, collapsed, membership } = talkOrganization;
  if (pendingTopic?.section === id) pendingTopic = null;
  if (talkOrganization.draft?.section === id) talkOrganization.draft = null;
  sections.delete(id);
  collapsed.delete(id);
  for (const [talk, section] of membership) {
    if (section === id) membership.delete(talk);
  }
  saveTalkOrganization();
  renderTalks();
}

function renameTalk(row, trigger) {
  editTalkName({
    title: "重命名会话", label: "会话名称（留空恢复原名）", value: talkTitle(row), allowEmpty: true,
  }, trigger, name => {
    if (name && name !== row.title) talkOrganization.titles.set(row.id, name);
    else talkOrganization.titles.delete(row.id);
    saveTalkOrganization();
    renderTalks();
  });
}

function editTalkName({ title, label, value, allowEmpty = false }, trigger, action) {
  closeMenus();
  const dialog = $("talk-name");
  const input = $("talk-name-input");
  const form = input.form;
  const save = form.querySelector('[value="save"]');
  const valid = () => input.value.length <= TALK_NAME_MAX && (allowEmpty || !!input.value.trim());
  const updateSave = () => { save.disabled = !valid(); };
  const workspace = deskNow;
  const focusKey = talkFocusKey(trigger);
  $("talk-name-title").textContent = title;
  form.querySelector("label").textContent = label;
  input.value = value;
  input.required = !allowEmpty;
  input.oninput = updateSave;
  updateSave();
  form.onsubmit = event => { if (!valid()) event.preventDefault(); };
  form.querySelector('[type="button"]').onclick = () => dialog.close();
  dialog.returnValue = "";
  dialog.showModal();
  input.select();
  dialog.addEventListener("close", () => {
    if (dialog.returnValue === "save" && deskNow === workspace) action(input.value.trim());
    returnFocus(findTalkFocus(focusKey) || trigger);
  }, { once: true });
}

function confirmDelete(label, action, trigger = document.activeElement) {
  closeMenus();
  const dialog = $("confirm-delete");
  dialog.querySelector("p").textContent = label;
  dialog.returnValue = "";
  dialog.showModal();
  dialog.addEventListener("close", () => {
    const deleted = dialog.returnValue === "delete";
    if (deleted) action();
    returnFocus(typeof trigger === "function" ? trigger(deleted) : trigger);
  }, { once: true });
}

function activateRow(row) {
  row.tabIndex = 0;
  row.onkeydown = event => {
    if (event.target !== row || !["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    row.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: event.shiftKey }));
  };
}

const statusPanel = $("status-details");
const statusTriggers = [$("side-status"), $("bar-status")];
let statusAnchor = null;
let statusPinned = false;
let statusTimer = 0;

function positionStatus() {
  if (!statusAnchor) return;
  const anchor = statusAnchor.getBoundingClientRect();
  const width = statusPanel.offsetWidth;
  statusPanel.style.left = Math.max(12, Math.min(anchor.left, innerWidth - width - 12)) + "px";
  const fromSide = statusAnchor === $("side-status");
  statusPanel.style.top = (fromSide ? Math.max(12, anchor.top - statusPanel.offsetHeight - 8) : anchor.bottom + 8) + "px";
}

function closeStatus(focus = false) {
  clearTimeout(statusTimer);
  if (!statusAnchor) return;
  const anchor = statusAnchor;
  statusAnchor = null;
  statusPinned = false;
  statusPanel.hidden = true;
  anchor.setAttribute("aria-expanded", "false");
  if (focus) anchor.focus();
}

function openStatus(anchor, pinned = false) {
  closeMenus();
  showDesks(false);
  statusAnchor = anchor;
  statusPinned = pinned;
  anchor.setAttribute("aria-expanded", "true");
  statusPanel.hidden = false;
  $("status-updates").hidden = !document.body.hasAttribute("data-update");
  positionStatus();
  if (pinned) statusPanel.focus({ preventScroll: true });
}

for (const trigger of statusTriggers) {
  trigger.onclick = () => {
    if (statusAnchor === trigger && statusPinned) closeStatus(true);
    else openStatus(trigger, true);
  };
  trigger.onpointerenter = () => {
    clearTimeout(statusTimer);
    if (!statusAnchor && !statusPinned) statusTimer = setTimeout(() => openStatus(trigger), 300);
  };
  trigger.onpointerleave = () => { clearTimeout(statusTimer); if (!statusPinned) statusTimer = setTimeout(closeStatus, 150); };
}
statusPanel.onpointerenter = () => clearTimeout(statusTimer);
statusPanel.onpointerleave = () => { if (!statusPinned) statusTimer = setTimeout(closeStatus, 150); };
window.addEventListener("resize", positionStatus);
new ResizeObserver(positionStatus).observe(statusPanel);
document.addEventListener("pointerdown", event => {
  if (!statusPanel.contains(event.target) && !statusTriggers.some(node => node.contains(event.target))) closeStatus();
}, true);
$("status-approval").onclick = () => {
  closeStatus();
  if (drawerMode && document.body.dataset.side === "on") setSide(false, false);
  if (COMPACT.matches && document.body.dataset.files === "on") $("act-files").click();
  requestAnimationFrame(() => {
    const card = pendingAsk?.card;
    if (!card) return;
    followLatest(false);
    card.querySelector("button:enabled")?.focus();
    card.querySelector(".ask__row")?.scrollIntoView({ block: "nearest" });
  });
};
$("status-updates").onclick = () => {
  setSide(true, false);
  document.dispatchEvent(new Event("feiyu:reveal-update"));
};
document.addEventListener("feiyu:show-updates", () => {
  setSide(true, false);
  requestAnimationFrame(() => $("update-slot").querySelector(".update-entry")?.focus());
});

function syncDrawerFocus() {
  const sideLayer = drawerMode && document.body.dataset.side === "on";
  const fileLayer = COMPACT.matches && document.body.dataset.files === "on";
  for (const panel of [conversation, $("shelf"), passStage]) panel.inert = sideLayer || fileLayer;
  $("side").inert = document.body.dataset.side === "off" || fileLayer && !sideLayer;
  const files = document.querySelector(".files-panel");
  if (files) files.inert = sideLayer;
}

function setSide(on, remember = !drawerMode, focus = false) {
  closeStatus();
  document.body.dataset.side = on ? "on" : "off";
  $("side-toggle").setAttribute("aria-expanded", String(on));
  $("scrim").hidden = !on || !drawerMode;
  syncDrawerFocus();
  if (focus && drawerMode) (on ? $("new-talk") : $("side-toggle")).focus();
  if (!remember) return;
  try { localStorage.setItem(SIDE_KEY, on ? "on" : "off"); } catch { /* 无痕窗口 */ }
}

const NARROW = matchMedia("(max-width: 1100px)");
const COMPACT = matchMedia("(max-width: 759px)");
let drawerMode;
function watchNarrow() {
  const useDrawer = COMPACT.matches || (NARROW.matches && document.body.dataset.files === "on");
  if (drawerMode === useDrawer) { syncDrawerFocus(); return; }
  drawerMode = useDrawer;
  document.body.toggleAttribute("data-narrow", useDrawer);
  let preference;
  try { preference = localStorage.getItem(SIDE_KEY); } catch { /* Storage is optional. */ }
  setSide(!useDrawer && preference !== "off", false);
}

watchNarrow();
NARROW.addEventListener("change", watchNarrow);
COMPACT.addEventListener("change", watchNarrow);
new MutationObserver(watchNarrow).observe(document.body, { attributes: true, attributeFilter: ["data-files"] });
$("side-toggle").onclick = () => setSide(document.body.dataset.side === "off", !drawerMode, true);
$("scrim").onclick = () => { setSide(false); $("side-toggle").focus(); };

function startTalk(section) {
  pendingTopic = section ? { section, request: crypto.randomUUID() } : null;
  if (section && talkOrganization.collapsed.delete(section)) {
    saveTalkOrganization();
    renderTalks();
  }
  if (drawerMode) setSide(false, false);
  showShelf(false);
  showBiscuitPass(false);
  const target = pendingTopic;
  if (!send(target ? { op: "new", request: target.request } : { op: "new" }, error => {
    if (pendingTopic === target) pendingTopic = null;
    sayOnce("off", "消息未送出：" + String(error).slice(0, 90));
  }) && pendingTopic === target) pendingTopic = null;
}

$("new-talk").onclick = () => startTalk();
$("new-section").onclick = () => editSection(null, $("new-section"));
$("find").addEventListener("input", renderTalks);
$("toggle-find").onclick = () => showTalkSearch($("side-find-wrap").hidden);
$("find").onkeydown = event => {
  if (event.key !== "Escape" || event.isComposing) return;
  event.stopPropagation();
  showTalkSearch(false);
  $("toggle-find").focus();
};

if (DESKTOP?.platform === "win32") {
  const syncTitleTheme = () => DESKTOP.core.invoke("title_theme", {
    dark: document.documentElement.dataset.theme === "dark",
  }).catch(() => {});
  window.addEventListener("biscuit:theme", syncTitleTheme);
  syncTitleTheme();
} else if (DESKTOP) {
  const win = DESKTOP.window.getCurrentWindow();
  $("win-min").onclick = () => win.minimize();
  $("win-max").onclick = () => win.toggleMaximize();
  $("win-close").onclick = () => win.close();
  DESKTOP.event.listen("feiyu://window-maximized", ({ payload }) => {
    $("win-max").setAttribute("aria-label", payload ? "还原" : "最大化");
    $("win-max").querySelector("svg").innerHTML = payload
      ? '<path d="M6 6V3h7v7h-3M3 6h7v7H3z"/>' : '<rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/>';
  });
} else {
  ["win-min", "win-max", "win-close"].forEach((id) => { $(id).hidden = true; });
  $("act-files").hidden = true;
}

function drawClips() {
  const list = $("clips");
  list.hidden = !clips.length;
  list.replaceChildren(...clips.map((clip, n) => {
    const li = document.createElement("li");
    li.className = "clip";
    li.dataset.state = clip.state;
    if (clip.error) li.title = clip.error;
    li.append(document.createTextNode(clip.name +
      (clip.state === "uploading" ? " 上传中…" : clip.state === "failed" ? " 失败" : "")));
    if (clip.state !== "uploading") {
      const x = document.createElement("button");
      x.type = "button";
      x.textContent = "×";
      x.title = "去掉";
      x.onclick = () => { clips.splice(n, 1); drawClips(); };
      li.append(x);
    }
    return li;
  }));
  syncSubmit();
}

async function upload(file) {
  const clip = { name: file.name, state: "uploading", path: "" };
  clips.push(clip);
  drawClips();
  try {
    if (!DESKTOP || pathSwitch) throw Error("工作台尚未就绪");
    const desk = deskNow;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (desk !== deskNow || pathSwitch) throw Error("工作台已切换");
    const path = await DESKTOP.core.invoke("upload", { name: file.name, data: [...bytes] });

    clip.state = "ready";
    clip.path = path;
    clip.name = path;
  } catch (err) {
    clip.state = "failed";
    clip.error = String(err).slice(0, 120);
  }
  drawClips();
}

$("file").onchange = (e) => {
  [...e.target.files].forEach(upload);
  e.target.value = "";          // 同一个文件想再传一次也得能触发 change
};

function dropping(on) {
  const box = $("composer");
  if (on === !!box.dataset.drop) return;
  if (on) box.dataset.drop = "1";
  else delete box.dataset.drop;
  if (on) inputEl.placeholder = "松手就传进工作区";
  else syncHello();
}

document.addEventListener("dragover", (e) => {
  e.preventDefault();
  if ([...(e.dataTransfer?.types || [])].includes("Files")) dropping(true);
});
document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) dropping(false); });
document.addEventListener("drop", (e) => {
  e.preventDefault();
  dropping(false);
  [...(e.dataTransfer?.files || [])].forEach(upload);
});

inputEl.addEventListener("paste", event => {
  const files = [...(event.clipboardData?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  files.forEach(upload);
});

let online = false;

function hello() {
  online = true;
  syncSubmit();
  setDot("ready", "就绪");
  send({ op: "command", text: "/help" });
  send({ op: "status" });
  send({ op: "sessions" });
  send({ op: "bots" });
  if (passOpen()) send({ op: "models" });
  if (shelfOpen()) {
    send({ op: "catalog" });
    send({ op: "profiles" });
    send({ op: "settings" });
  }
}

function inbound(raw) {
  if (pathSwitch?.started) { pathSwitch.events.push(raw); return; }
  let ev;
  try { ev = JSON.parse(raw); } catch { return; }
  try {
    handle(ev);
  } catch {
    console.error("[feiyu] 这条事件没处理完");
    closeSaying();
    toolBlocks.clear();
    toolSeen.clear();
    pendingPreview = null;
    block("出错", "block--note").innerHTML =
      '<p class="note" data-level="error">界面未能读取一条事件，可以继续对话。</p>';
  }
}

function send(msg, onError, onSent) {
  if (!online || !DESKTOP) {
    sayOnce("off", "没连上，这条没发出去");
    return false;
  }
  const request = DESKTOP.core.invoke("send", { line: JSON.stringify(msg) });
  request.then(onSent, error => {
    if (onError) onError(error);
    else sayOnce("off", "消息未送出：" + String(error).slice(0, 90));
  });
  return true;
}

function connect() {
  if (!DESKTOP) return;
  DESKTOP.event.listen("feiyu://event", e => inbound(e.payload));
  const reconnect = () => DESKTOP.core.invoke("connect").then(path => {
    setDesk(path);
    if (term) term.write("\x1bc", startTerm);
    hello();
  }).catch(error => {
    online = false;
    syncSubmit();
    updateThinking();
    sayOnce("off", String(error).slice(0, 100));
  });
  DESKTOP.event.listen("feiyu://state", e => {
    if (e.payload.state === "starting") {
      online = false;
      syncSubmit();
      if (pathSwitch) {
        pathSwitch.started = true;
        dropAsk();
      } else if (deskNow) resetDeskView();
    }
    if (e.payload.state === "error") {
      connectionGeneration++;
      online = false;
      closeSaying();
      thinkingStatus = {};
      busy = false;
      syncSubmit();
      stopWait();
      updateThinking();
      sayOnce("off", "Agent 已断开");
    }
  });
  document.addEventListener("feiyu:reconnect", reconnect);
  reconnect();
}

function grow() {
  if (!CSS.supports("field-sizing", "content")) {
    inputEl.style.height = "auto";
    inputEl.style.height = inputEl.scrollHeight + "px";
  }
  syncSubmit();
}

let sendingPrompt = false;
function canSubmit() {
  return online && !sendingPrompt && !pathSwitch &&
    !clips.some(clip => clip.state === "uploading" || clip.state === "failed") &&
    !!(inputEl.value.trim() || clips.some(clip => clip.state === "ready"));
}

function syncSubmit() {
  const ready = canSubmit();
  $("send").hidden = busy && !ready;
  $("stop").hidden = !busy || ready;
  $("send").disabled = !ready;
  const connect = DESKTOP && document.body.dataset.needModel && !inputEl.value.trimStart().startsWith("/");
  const label = busy ? "加入发送队列" : connect ? "先连接模型" : "发送";
  $("send").setAttribute("aria-label", label);
  $("send").title = label;
  const note = $("composer-note");
  note.textContent = clips.some(clip => clip.state === "uploading") ? "附件正在上传…" :
    clips.some(clip => clip.state === "failed") ? "请移除上传失败的附件后再发送" :
    busy && ready ? "发送后排队 · Esc 中断当前操作" : "";
  note.hidden = !note.textContent;
}

function submit() {
  if (!canSubmit()) return;
  const draft = inputEl.value;
  let text = draft.trim();
  const ready = clips.filter(clip => clip.state === "ready");
  const command = text.startsWith("/");
  if (DESKTOP && studio && !command && document.body.dataset.needModel) {
    if (thinkingStatus.subscription === "chatgpt" || !models?.rows?.some(row => row.has_key)) openConnections();
    else modelPill.click();
    return;
  }
  if (ready.length && !command) {
    const lines = ready.map(clip => "- " + clip.path).join("\n");
    text = (text ? text + "\n\n" : "") + "我上传了这些文件（相对工作区）：\n" + lines;
  }
  if (!text) return;
  if (text === "/help") wantHelp = true;
  sendingPrompt = true;
  syncSubmit();
  if (!send({ op: command ? "command" : "prompt", text }, error => {
    sendingPrompt = false;
    syncSubmit();
    if (text === "/help") wantHelp = false;
    sayOnce("off", "消息未送出：" + error.message);
  }, () => {
    sendingPrompt = false;
    dropUnread();
    if (!command && ready.length) {
      clips = clips.filter(clip => !ready.includes(clip));
      drawClips();
    }
    if (inputEl.value === draft) {
      inputEl.value = "";
      grow();
      hidePalette();
    }
    syncSubmit();
  })) { sendingPrompt = false; syncSubmit(); }
}

let palIndex = 0;
let palItems = [];
let palMoved = false;

let cmdArgs = {};

let mention = null;
function mentionAt() {
  const before = inputEl.value.slice(0, inputEl.selectionStart);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !" \t\n\r([{（「【".includes(before[at - 1])) return null;
  const typed = before.slice(at + 1);
  if (/\s/.test(typed)) return null;
  return { at, typed };
}

function showPalette() {
  const typed = inputEl.value;
  if (!typed.startsWith("/") || typed.includes("\n")) return showMentions();
  const cut = typed.indexOf(" ");
  if (cut < 0) {
    palItems = commands
      .filter((c) => c.name.startsWith(typed))
      .map((c) => ({ text: c.name, name: c.name, about: c.about, whole: false }));
    palItems.sort((a, b) => (b.name === typed) - (a.name === typed));
  } else {
    const head = typed.slice(0, cut);
    const rest = typed.slice(cut + 1);
    if (rest.includes(" ")) return hidePalette();      // 参数超过一个词就不猜了
    palItems = (cmdArgs[head] || [])
      .filter((a) => a.startsWith(rest))
      .map((a) => ({ text: head + " " + a, name: a, about: head.slice(1), whole: true }));
    palItems.sort((a, b) => (b.name === rest) - (a.name === rest));
  }
  return paint();
}

function showMentions() {
  const spot = mentionAt();
  if (!spot) return hidePalette();
  if (!mention || mention.prefix !== spot.typed) {
    return send({ op: "paths", prefix: spot.typed });
  }
  palItems = mention.rows.map((path) => ({
    text: path, name: path, about: path.endsWith("/") ? "目录" : "文件",
    at: spot.at, path,
  }));
  return paint();
}

function paint() {
  if (!palItems.length) return hidePalette();
  palIndex = Math.min(palIndex, palItems.length - 1);
  paletteEl.replaceChildren(...palItems.map((c, n) => {
    const el = document.createElement("div");
    el.className = "palette__item";
    el.id = "input-option-" + n;
    el.setAttribute("role", "option");
    el.setAttribute("aria-selected", n === palIndex ? "true" : "false");
    el.innerHTML = `<span class="palette__name">${esc(c.name)}</span>` +
                   `<span class="palette__about">${esc(c.about)}</span>`;
    el.onmousedown = (e) => { e.preventDefault(); pick(n); };
    return el;
  }));
  showSoft(paletteEl);
  inputEl.setAttribute("aria-activedescendant", "input-option-" + palIndex);
  inputEl.setAttribute("aria-controls", "palette");
  document.dispatchEvent(new Event("feiyu:close-thinking"));
  openModels(false);          // 两张清单占的是同一块地方，一次只开一张
  paletteEl.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
}

function hidePalette() {
  hideSoft(paletteEl);
  inputEl.removeAttribute("aria-activedescendant");
  inputEl.removeAttribute("aria-controls");
  palItems = [];
  palIndex = 0;
  palMoved = false;
}

function hideSoft(el) { el.hidden = true; }
function showSoft(el) {
  el.hidden = false;
  positionMenu(el);
}

function positionMenu(el) {
  if (el.hidden) return;
  const box = $("composer").getBoundingClientRect();
  const area = conversation.getBoundingClientRect();
  const anchor = (el === modelsEl ? modelPill : inputEl).getBoundingClientRect();
  const above = box.top - Math.max(12, area.top + 12) - 8;
  const below = Math.min(innerHeight - 12, area.bottom - 12) - box.bottom - 8;
  const flip = above < Math.min(el.scrollHeight, 250) && below > above;
  el.toggleAttribute("data-below", flip);
  el.style.setProperty("--menu-height", Math.max(32, Math.min(300, flip ? below : above)) + "px");
  const left = (anchor.left + anchor.right - el.offsetWidth) / 2 - box.left;
  el.style.setProperty("--menu-left", Math.max(0, Math.min(left, box.width - el.offsetWidth)) + "px");
}

$("attach").onclick = () => $("file").click();
const menuSize = new ResizeObserver(() => {
  [modelsEl, paletteEl].forEach(positionMenu);
  inputEl.toggleAttribute("data-multiline", inputEl.offsetHeight > 25);
});
menuSize.observe(conversation);
menuSize.observe($("composer"));
menuSize.observe(inputEl);

function pick(n) {
  const chosen = palItems[n];
  if (!chosen) return;
  if (chosen.path !== undefined) {
    const caret = inputEl.selectionStart;
    const folder = chosen.path.endsWith("/");
    const head = inputEl.value.slice(0, chosen.at + 1) + chosen.path + (folder ? "" : " ");
    inputEl.value = head + inputEl.value.slice(caret);
    hidePalette();
    inputEl.focus();
    inputEl.setSelectionRange(head.length, head.length);
    grow();
    if (folder) showPalette();      // 补到目录就接着往下一层补
    return;
  }
  inputEl.value = chosen.whole ? chosen.text : chosen.text + " ";
  hidePalette();
  inputEl.focus();
  grow();
  if (!chosen.whole) showPalette();
}

inputEl.addEventListener("input", () => {
  palMoved = false;
  grow();
  showPalette();
});

document.addEventListener("selectionchange", () => {
  if (document.activeElement !== inputEl) return;
  if (!paletteEl.hidden || mentionAt()) showPalette();
});

inputEl.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (!paletteEl.hidden && palItems.length) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : palItems.length - 1;
      palIndex = (palIndex + step) % palItems.length;
      palMoved = true;
      return showPalette();
    }
    if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); return pick(palIndex); }
    if (e.key === "Enter" && !e.shiftKey && palMoved) { e.preventDefault(); return pick(palIndex); }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return hidePalette();
    }
  }
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
});

inputEl.addEventListener("keydown", (e) => {
  if (!e.isComposing && e.keyCode !== 229 && e.key === "Tab" && e.shiftKey && paletteEl.hidden) {
    e.preventDefault();
    send({ op: "cycle_mode" }, undefined, () => {
      const trigger = $("bar-status").getClientRects().length ? $("bar-status") : $("side-status");
      const modeChanged = () => {
        if (!statusPinned) { openStatus(trigger); statusTimer = setTimeout(closeStatus, 1800); }
      };
      requestAnimationFrame(modeChanged);
    });
  }
});
const menu = { find: "", at: 0, moved: false, list: null, foot: null, box: null };
const MENU_FIND_AFTER = 8;

function modelSource(row) {
  if (row.plan === "biscuit-gateway") return "Biscuit 订阅";
  if (row.kind === "chatgpt" || row.account) return "ChatGPT 账户";
  return row.plan ? "国内编程套餐" : "自定义 API";
}

function modelsOpen() { return !modelsEl.hidden; }

function menuRows() {
  const q = menu.find.trim().toLowerCase();
  const rows = rowsOf(models && models.rows);
  return q ? rows.filter((r) => (r.name + " " + r.model).toLowerCase().includes(q)) : rows;
}

function openModels(on) {
  if (on) {
    closeStatus();
    document.dispatchEvent(new Event("feiyu:close-thinking"));
    showSoft(modelsEl);
  }
  else hideSoft(modelsEl);
  modelPill.setAttribute("aria-expanded", String(on));
  if (!on) {
    if (modelsEl.contains(document.activeElement)) modelPill.focus();
    return;
  }
  hidePalette();
  menu.find = "";
  menu.at = 0;
  menu.moved = false;
  modelsEl.replaceChildren();
  const card = document.createElement("div");
  card.className = "models__card";
  menu.box = document.createElement("input");
  menu.box.className = "models__find";
  menu.box.type = "search";
  menu.box.placeholder = "筛一下…";
  menu.box.setAttribute("aria-label", "筛选模型");
  menu.box.setAttribute("role", "combobox");
  menu.box.setAttribute("aria-controls", "model-options");
  menu.box.setAttribute("aria-expanded", "true");
  menu.box.spellcheck = false;
  menu.box.oninput = () => {
    menu.find = menu.box.value;
    menu.at = 0;
    menu.moved = true;
    drawModelsList();
  };
  menu.list = document.createElement("ul");
  menu.list.className = "models__list";
  menu.list.id = "model-options";
  menu.list.setAttribute("role", "listbox");
  menu.list.setAttribute("aria-label", "模型");
  menu.list.tabIndex = -1;
  menu.foot = document.createElement("p");
  menu.foot.className = "models__foot";
  const actions = document.createElement("div");
  actions.className = "models__actions";
  const passBtn = document.createElement("button");
  passBtn.className = "manage-connections";
  passBtn.type = "button";
  passBtn.textContent = "Biscuit 订阅";
  passBtn.onclick = openBiscuitPass;
  const manage = document.createElement("button");
  manage.className = "manage-connections";
  manage.type = "button";
  manage.textContent = "管理模型与订阅…";
  manage.onclick = openConnections;
  actions.append(passBtn, manage);
  card.append(menu.box, menu.list, menu.foot, actions);
  modelsEl.append(card);
  send({ op: "models" });
  drawModelsList();
}

function drawModelsList() {
  if (!modelsOpen() || !menu.list) return;
  const all = rowsOf(models && models.rows);
  const rows = menuRows();
  const live = rows.filter((r) => r.has_key);
  if (!menu.moved) menu.at = Math.max(0, live.findIndex((r) => r.using));
  menu.at = Math.max(0, Math.min(menu.at, live.length - 1));
  const lit = live[menu.at];

  menu.box.hidden = all.length <= MENU_FIND_AFTER;
  if (!menu.box.hidden && document.activeElement === menu.list) menu.box.focus();
  const out = [];
  rows.forEach((row, index) => {
    const li = document.createElement("li");
    li.className = "models__row";
    li.id = "model-option-" + index;
    li.setAttribute("role", "option");
    li.setAttribute("aria-selected", String(row === lit));
    if (row.using) li.dataset.now = "1";
    if (!row.has_key) li.setAttribute("aria-disabled", "true");
    li.innerHTML = `<span class="models__name"></span><span class="models__id"></span>`;
    li.querySelector(".models__name").textContent = row.name;
    li.querySelector(".models__id").textContent =
      [modelSource(row), row.account_label || (row.model !== row.name && row.model)].filter(Boolean).join(" · ") + (row.vision ? " · 认图" : "") + (row.has_key ? "" : row.account ? " · 已退出" : " · 没有 key");
    if (row.using) li.insertAdjacentHTML("beforeend", `<span class="models__now">在用</span>`);
    li.onclick = () => pickModel(row);
    out.push(li);
  });
  menu.list.replaceChildren(...out);
  const hot = menu.list.querySelector('[aria-selected="true"]');
  for (const el of [menu.box, menu.list]) {
    if (hot) el.setAttribute("aria-activedescendant", hot.id);
    else el.removeAttribute("aria-activedescendant");
  }
  if (hot) hot.scrollIntoView({ block: "nearest" });
  positionMenu(modelsEl);

  menu.foot.textContent = !models ? "读取中…"
    : !all.length ? "还没有可用模型"
    : !rows.length ? "没有叫这个的"
    : busy ? "这一轮还在跑，跑完才换过去"
    : "";
  menu.foot.hidden = !menu.foot.textContent;
}

function pickModel(row) {
  if (!row || !row.has_key) return;
  openModels(false);
  if (!row.using) tune("/model " + row.name);
}

modelPill.onclick = () => {
  openModels(!modelsOpen());
  if (!modelsOpen()) return;
  (menu.box.hidden ? menu.list : menu.box).focus();
};

modelsEl.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.target.closest(".manage-connections") && e.key !== "Escape") return;
  const live = menuRows().filter((r) => r.has_key);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!live.length) return;
    menu.at = (menu.at + (e.key === "ArrowDown" ? 1 : live.length - 1)) % live.length;
    menu.moved = true;
    drawModelsList();
  } else if (e.key === "Enter") {
    e.preventDefault();
    pickModel(live[menu.at]);
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    openModels(false);
  }
});
document.addEventListener("mousedown", (e) => {
  if (modelsOpen() && !modelsEl.contains(e.target) && !modelPill.contains(e.target)) {
    openModels(false);
  }
});
function closeMenus() {
  closeTalkActions();
  closeStatus();
  hidePalette();
  openModels(false);
  document.dispatchEvent(new Event("feiyu:close-thinking"));
}
document.addEventListener("feiyu:thinking", () => {
  closeStatus();
  hidePalette();
  openModels(false);
  if (pendingAsk && follow) keepBottom(true);
});

function returnFocus(previous) {
  if (previous?.getClientRects().length && !previous.closest("[hidden], [inert]")) {
    previous.focus();
    if (document.activeElement === previous) return;
  }
  if (drawerMode && previous?.closest("#side")) $("side-toggle").focus();
  else inputEl.focus();
}

document.addEventListener("keydown", event => {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.querySelector("dialog[open], :popover-open")) return;
  const { key } = event;
  const terminal = event.composedPath().includes($("term"));
  if (key === "Escape") {
    if (!$("status-details").hidden) closeStatus(true);
    else if (!$("desks").hidden) showDesks(false, true);
    else if (modelsOpen()) openModels(false);
    else if (!paletteEl.hidden) hidePalette();
    else if (!document.dispatchEvent(new Event("feiyu:collapse-update", { cancelable: true }))) return;
    else if (drawerMode && document.body.dataset.side === "on") {
      setSide(false, !drawerMode, true);
    } else if (innerWidth < 760 && document.body.dataset.files === "on") {
      $("act-files").click();
      $("act-files").focus();
    } else if (shelfOpen()) {
      event.preventDefault();
      showShelf(false);
    } else if (passOpen()) {
      event.preventDefault();
      showBiscuitPass(false);
    } else if (terminal) { showTerm(false); $("act-term").focus(); }
    else if (busy) interrupt();
    return;
  }

  if ((event.ctrlKey || event.metaKey) && !event.repeat) {
    if (key.toLowerCase() === "p" && !terminal && !event.shiftKey) { event.preventDefault(); openNavigator(); }
    if (key.toLowerCase() === "y" && !terminal && event.shiftKey) { event.preventDefault(); studio?.open("delivery"); }
    if (key === "k") { event.preventDefault(); showShelf(!shelfOpen()); }
    if (key === "n") { event.preventDefault(); $("new-talk").click(); }
    if (key === "b") { event.preventDefault(); $("side-toggle").click(); }
    if (key === "`") { event.preventDefault(); showTerm(!termOn); }
    return;
  }

  if (event.altKey && !event.ctrlKey && !event.metaKey && key.toLowerCase() === "a") {
    event.preventDefault();
    $("file").click();
    return;
  }
  const at = event.composedPath()[0];
  if (["PageUp", "Home"].includes(key) && (at === document.body || sheetEl.contains(at))
      && !at.closest("input, textarea, select, [contenteditable]")) followLatest(false);
  const ask = pendingAsk;
  if (!ask || pathSwitch || !ask.card.hasAttribute("data-armed") || ask.card.dataset.state !== "pending" || !/^[1-9]$/.test(key)) return;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.repeat || terminal) return;
  if (inputEl.value || !window.getSelection()?.isCollapsed || !ask.card.getClientRects().length
      || ask.card.closest("[hidden], [inert]") || shelfOpen()
      || (drawerMode && document.body.dataset.side === "on")
      || !paletteEl.hidden || modelsOpen() || !$("desks").hidden
      || !$("status-details").hidden || $("thinking-control").hasAttribute("data-open")) return;
  if (at !== document.body && at !== inputEl && !ask.card.contains(at)) return;
  if (at !== inputEl && at.closest("input, textarea, select, [contenteditable]")) return;
  const button = ask.keys[Number(key) - 1];
  if (!button || button.disabled || !askActionVisible(button)) return;
  event.preventDefault();
  button.click();
});

function askActionVisible(button) {
  if (!button.getClientRects().length) return false;
  const view = sheetEl.getBoundingClientRect();
  const left = Math.max(0, view.left), right = Math.min(window.innerWidth, view.right);
  const top = Math.max(0, view.top), bottom = Math.min(window.innerHeight, view.bottom);
  const rect = button.getBoundingClientRect();
  const ix1 = Math.max(rect.left, left), ix2 = Math.min(rect.right, right);
  const iy1 = Math.max(rect.top, top), iy2 = Math.min(rect.bottom, bottom);
  if (ix2 - ix1 < 4 || iy2 - iy1 < 4) return false;
  const hit = document.elementFromPoint((ix1 + ix2) / 2, (iy1 + iy2) / 2);
  return !!(hit && (hit === button || button.contains(hit)));
}

$("send").onclick = submit;
$("stop").onclick = interrupt;

function interrupt() {
  if (!send({ op: "interrupt" })) return;
  interruptedTurn = true;
  flushStream(performance.now(), true);
  closeSaying();
  closeThinking();
  dropAsk();
}

streamEl.addEventListener("click", async (e) => {
  const link = e.target.closest("a[href]");
  if (link) {
    e.preventDefault();
    DESKTOP?.core.invoke("open_url", { url: link.href }).catch(() => {});
    return;
  }

  const btn = e.target.closest("[data-copy]");
  if (!btn) return;
  const code = btn.closest(".code").querySelector("code");
  const said = (ok) => {
    btn.classList.toggle("is-done", ok);
    btn.setAttribute("aria-label", ok ? "已复制" : "复制失败");
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
      btn.classList.remove("is-done");
      btn.setAttribute("aria-label", "复制代码");
    }, 1500);
  };
  try {
    await navigator.clipboard.writeText(code.textContent);
    said(true);
  } catch {
    const box = document.createElement("textarea");
    box.value = code.textContent;
    box.style.cssText = "position:fixed;opacity:0";
    document.body.append(box);
    box.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    box.remove();
    said(ok);
  }
});

toEnd = document.createElement("button");
toEnd.type = "button";
toEnd.className = "to-end";
toEnd.title = "回到最新";
toEnd.hidden = true;
toEnd.innerHTML = '<span class="to-end__arrow" aria-hidden="true">↓</span>'
  + '<span class="to-end__n"><span></span></span>';
conversation.append(toEnd);
toEnd.onclick = () => {
  const mark = unseen.count && unseen.mark && unseen.mark.isConnected ? unseen.mark : null;
  const at = mark
    ? mark.getBoundingClientRect().top - sheetEl.getBoundingClientRect().top + sheetEl.scrollTop - 16
    : -1;
  if (mark && at > sheetEl.scrollTop + 8) {
    scrollToTop(at);
    unseen.count = 0;
    drawToEnd();
    return;
  }
  followLatest(true);
  scrollToTop(sheetEl.scrollHeight);
  sawAll();
};
sheetEl.addEventListener("wheel", event => {
  if (event.deltaY < 0) followLatest(false);
  else if (event.deltaY > 0 && atBottom()) followLatest(true);
}, { passive: true });
sheetEl.addEventListener("scroll", () => {
  const top = sheetEl.scrollTop;
  const programmatic = programTop !== null && Math.abs(top - programTop) < 1;
  programTop = null;
  const limit = sheetEl.scrollHeight - sheetEl.clientHeight;
  const layoutChanged = limit !== lastScrollLimit;
  lastScrollLimit = limit;
  if (!programmatic && !layoutChanged) {
    // Chromium can round a fractional programmatic position back to zero
    // when zoom changes. A tiny clamp within the bottom tolerance is not a
    // scroll-away gesture. Wheel and keyboard intent are handled separately.
    if (top < lastTop && !atBottom()) followLatest(false);
    else if (top > lastTop && atBottom()) followLatest(true);
  }
  lastTop = top;
  sawAll();
  drawToEnd();
});
document.addEventListener("selectionchange", () => {
  const selection = window.getSelection();
  const selected = selection && !selection.isCollapsed && sheetEl.contains(selection.anchorNode);
  if (selected) followLatest(false);
  for (const host of deferredMarkdown) {
    if (host.isConnected) {
      paintInto(host);
      if (liveMarkdown.get(host)?.closed && !deferredMarkdown.has(host)) liveMarkdown.delete(host);
    } else deferredMarkdown.delete(host);
  }
  const turn = selected ? selection.anchorNode.parentElement?.closest(".history-turn") : null;
  if (selectedTurn !== turn) {
    selectedTurn?.removeAttribute("data-selected");
    turn?.setAttribute("data-selected", "");
    selectedTurn = turn;
  }
});
let selectedTurn = null;

const chatSize = new ResizeObserver(() => keepBottom(follow));
chatSize.observe(sheetEl);
chatSize.observe(streamEl);
document.fonts.ready.then(() => { keepBottom(follow); if (termOn) refitTerminal(); });
document.addEventListener("keydown", event => {
  if (event.key === "Tab" || /^(Arrow|Home|End|Page)/.test(event.key))
    document.documentElement.setAttribute("data-keyboard", "");
}, true);
document.addEventListener("pointerdown", () => document.documentElement.removeAttribute("data-keyboard"), true);
sheetEl.toggleAttribute("data-follow", follow);

window.addEventListener("blur", () => { away = true; });
window.addEventListener("focus", () => {
  away = false;
  if (!streamHidden()) flushStream(performance.now(), true);
  sawAll();
});
function streamVisibilityChanged() {
  away = streamHidden() || !document.hasFocus();
  if (streamHidden()) {
    cancelAnimationFrame(streamFrame);
    streamFrame = 0;
  } else flushStream(performance.now(), true);
}
document.addEventListener("visibilitychange", streamVisibilityChanged);
DESKTOP?.event.listen("feiyu://window-visible", ({ payload }) => {
  windowHidden = !payload;
  streamVisibilityChanged();
});
motion.addEventListener("change", () => { if (motion.matches) flushStream(performance.now(), true); });
document.addEventListener("pointerdown", () => { if (away) { away = false; sawAll(); } }, true);

const LONG_TURN = 10;       // 秒。NN/g：过了 10 秒，人的注意力就不在这个对话上了

function notifyUser(title, body) {
  if (!DESKTOP) return;
  DESKTOP.core.invoke("notify", { title, body }).catch(() => { /* 叫不出来不耽误别的 */ });
}

document.addEventListener("biscuit:mention", ({ detail }) => {
  if (detail?.path && !pathSwitch) studio?.mention(detail.path, detail.lines);
});

studio = window.createBiscuitStudio?.(welcome, {
  send: (...args) => send(...args),
  termTheme, pickDesk, openConnections, mountModelForm, modelSource,
  openBiscuitPass, closeBiscuitPass: () => showBiscuitPass(false), passHost: $("pass-panel"),
  setupVerify: () => openGeneralSetting("校验命令"),
  dismissLayers() {
    if (drawerMode) setSide(false, false);
    hidePalette();
    openModels(false);
    closeStatus();
    document.dispatchEvent(new Event("feiyu:close-thinking"));
  },
  draft(text) {
    if (shelfOpen()) showShelf(false);
    if (passOpen()) showBiscuitPass(false);
    if (COMPACT.matches && document.body.dataset.files === "on") $("act-files").click();
    const space = inputEl.selectionStart && !/\s/.test(inputEl.value[inputEl.selectionStart-1]) ? " " : "";
    inputEl.setRangeText(space + text, inputEl.selectionStart, inputEl.selectionEnd, "end");
    inputEl.focus();
    inputEl.dispatchEvent(new Event("input"));
  },
});
syncHello();
syncSubmit();
connect();
window.initFluidHover?.();
inputEl.focus();
