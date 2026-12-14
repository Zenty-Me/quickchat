const { invoke, Channel } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

import { PRESETS, inferProtocol, presetForProvider } from "./presets.js";

const $ = (id) => document.getElementById(id);
const qEl = $("q");
const threadEl = $("thread");
const statusEl = $("status");
const askView = $("ask");
const settingsView = $("settings");

let config = { hotkey: "", new_hotkey: "Ctrl+N", pin_hotkey: "Ctrl+Shift+P", active: "", providers: [] };
let sessionFile = { active: "", sessions: [] };
let streaming = false;
let streamTarget = null; // 流式回答记回发起时那个会话
let streamText = "";
let streamEl = null;
let errorText = "";
let pinned = false;
let editId = "";
let manualProto = false;
let fetchedModels = false;
let delArmedId = "";
let delSessionId = "";
let persistTimer = 0;
let keyTimer = 0;
let pendingImages = [];
const MAX_IMAGES = 4;

const newId = () => "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
// 按码点截断：UTF-16 slice 会切出孤立代理项，serde_json 拒绝整份 save_sessions 负载
const cut = (s, n) => Array.from(s).slice(0, n).join("");
const providerById = (id) => config.providers.find((p) => p.id === id);
const activeProvider = () => providerById(config.active);
const curSession = () => sessionFile.sessions.find((s) => s.id === sessionFile.active);

const ESC = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const markedLib = window.marked;
const purifyLib = window.DOMPurify;

function parseMd(src) {
  return purifyLib.sanitize(markedLib.parse(src, { breaks: true, gfm: true }));
}

// 同一段内容切会话/重绘时反复出现，缓存解析结果
const mdCache = new Map();
function md(src) {
  // 库没加载时退化成纯文本转义，不至于白屏
  if (!markedLib || !purifyLib) return `<p>${ESC(src).replace(/\n/g, "<br>")}</p>`;
  let out = mdCache.get(src);
  if (out === undefined) {
    out = parseMd(src);
    if (mdCache.size > 60) mdCache.clear();
    mdCache.set(src, out);
  }
  return out;
}

// 上下文与界面显示都是这一份消息，只截最后 6 条交给 ask
const sessionHistory = () => (curSession()?.messages || []).slice(-6);

// 一条消息 = .msg(.me|.ai) > .body(.md) + .acts(复制等)
function bubble(m) {
  const el = document.createElement("div");
  el.className = "msg " + (m.role === "user" ? "me" : "ai");
  const body = document.createElement("div");
  body.className = "body";
  if (m.role === "user") {
    if (m.images && m.images.length) {
      const imgs = document.createElement("div");
      imgs.className = "msg-imgs";
      for (const src of m.images) {
        if (typeof src !== "string" || !src.startsWith("data:image/")) continue;
        const img = document.createElement("img");
        img.src = src;
        imgs.append(img);
      }
      if (imgs.childElementCount) body.append(imgs);
    }
    if (m.content) {
      const txt = document.createElement("div");
      txt.textContent = m.content;
      body.append(txt);
    }
  } else {
    body.innerHTML = md(m.content);
  }
  el.append(body);
  if (m.role !== "user") el.append(msgActs(() => m.content));
  return el;
}

function msgActs(getText) {
  const acts = document.createElement("div");
  acts.className = "acts";
  const copy = document.createElement("button");
  copy.className = "link";
  copy.type = "button";
  copy.textContent = "复制";
  copy.onclick = () => {
    copyText(getText());
    copy.textContent = "已复制";
    setTimeout(() => (copy.textContent = "复制"), 1200);
  };
  acts.append(copy);
  return acts;
}

function atBottom() {
  return threadEl.scrollHeight - threadEl.scrollTop - threadEl.clientHeight < 48;
}

function scrollDown(force) {
  if (force || atBottom()) threadEl.scrollTop = threadEl.scrollHeight;
  updateJump();
}

// 往上翻历史时不抢滚动条，只在离开底部时露出「回到底部」
function updateJump() {
  $("jump").hidden = atBottom();
}

// 流式每帧重排整段会把主线程拖满（32 KB 时约 20 ms/帧）：已闭合的段落只解析一次，
// 每帧只重排最后一个未闭合段落（一个 div），长答案下帧成本与答案长度无关
let renderTimer = 0;
// 已固化的截止位置；它总是在代码块外，所以 fence 状态每帧从它重新推
let stableAt = 0;

function resetRender() {
  stableAt = 0;
}

// 推进到最后一个安全的空行，返回新固化的那段 HTML。
// 空行后面若还是同一列表（loose list / 缩进续行），在那里切会把列表拆开、编号从 1 重来，所以跳过
function foldStable(src) {
  const isItem = (l) => /^\s*([-*+]|\d+[.)])\s/.test(l);
  const nested = (l) => /^\s{2,}|^\t/.test(l);
  let pos = stableAt;
  let safe = -1;
  let inFence = false;
  let listOpen = false;
  while (pos < src.length) {
    const nl = src.indexOf("\n", pos);
    if (nl < 0) break;
    const line = src.slice(pos, nl);
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    else if (!inFence && !line.trim()) {
      // 找下一个非空行，它决定这个空行是不是真边界
      let next = "";
      for (let k = nl + 1; ;) {
        const m = src.indexOf("\n", k);
        if (m < 0) {
          next = src.slice(k);
          break;
        }
        if (src.slice(k, m).trim()) {
          next = src.slice(k, m);
          break;
        }
        k = m + 1;
      }
      // 结尾还没写完的内容不切，免得每帧都把最后一句重新解析
      if (next.trim() && !(listOpen && (isItem(next) || nested(next)))) safe = nl + 1;
    } else if (line.trim()) {
      if (isItem(line)) listOpen = true;
      else if (!nested(line)) listOpen = false;
    }
    pos = nl + 1;
  }
  if (safe < 0) return "";
  const html = parseMd(src.slice(stableAt, safe));
  stableAt = safe;
  return html;
}

function paintStream(force) {
  if (force) {
    clearTimeout(renderTimer);
    renderTimer = 0;
  } else if (renderTimer) return;
  else {
    renderTimer = setTimeout(() => {
      renderTimer = 0;
      paintStream(true);
    }, 60);
    return;
  }
  if (!streamEl) return;
  const stick = atBottom();
  const body = streamEl.querySelector(".body");
  const tail = body.lastElementChild;
  const done = foldStable(streamText);
  if (tail && done) tail.insertAdjacentHTML("beforebegin", done);
  if (tail) tail.innerHTML = parseMd(streamText.slice(stableAt));
  else body.innerHTML = parseMd(streamText);
  if (stick) threadEl.scrollTop = threadEl.scrollHeight;
}

function addMsgEl(el, force) {
  const stick = atBottom();
  threadEl.append(el);
  if (force || stick) threadEl.scrollTop = threadEl.scrollHeight;
}

function clearThread() {
  threadEl.textContent = "";
  appliedKey = "";
  streamEl = null;
  streamText = "";
  errorText = "";
  resetRender();
  $("stop").hidden = true;
}

// 切会话时整段重绘当前会话；内容没变（切回同一会话、空会话新建）就不重排，
// 长会话重绘一次实测 30–100 ms，全部卡在首次绘制前
let appliedKey = "";
function applySession() {
  const s = curSession();
  const last = s?.messages.at(-1);
  const key = s ? `${s.id}|${s.messages.length}|${last?.content.length ?? 0}|${last?.images?.length ?? 0}` : "";
  if (key && key === appliedKey && !streaming) return;
  clearThread();
  qEl.value = "";
  clearPendingImages();
  appliedKey = key;
  if (!s) return;
  for (const m of s.messages) threadEl.append(bubble(m));
  if (s.messages.length) threadEl.scrollTop = threadEl.scrollHeight;
}

function idleStatus() {
  return `Enter 发送 · Shift+Enter 换行 · Esc 隐藏 · ${config.new_hotkey} 新建 · ${config.pin_hotkey} 钉住`;
}

function setBusy(busy) {
  streaming = busy;
  $("stop").hidden = !busy;
  statusEl.textContent = busy ? "生成中…" : idleStatus();
}

// ---------- 会话 ----------

const newSessionObj = () => ({ id: newId(), title: "新会话", updated_at: Date.now(), messages: [] });

function relTime(t) {
  const d = Date.now() - (t || 0);
  if (d < 60e3) return "刚刚";
  if (d < 3600e3) return Math.floor(d / 60e3) + " 分钟前";
  if (d < 86400e3) return Math.floor(d / 3600e3) + " 小时前";
  if (d < 7 * 86400e3) return Math.floor(d / 86400e3) + " 天前";
  return new Date(t).toLocaleDateString("zh-CN");
}

async function persistSessions() {
  try {
    await invoke("save_sessions", { file: sessionFile });
  } catch (e) {
    // 内存数据保留，下次再存；不清空
    statusEl.textContent = "会话保存失败";
  }
}

async function loadSessions() {
  try {
    const f = await invoke("get_sessions");
    if (f && Array.isArray(f.sessions)) {
      sessionFile = { active: f.active || "", sessions: f.sessions };
    }
  } catch (e) {
    sessionFile = { active: "", sessions: [] };
  }
  if (!sessionFile.sessions.length) sessionFile.sessions.push(newSessionObj());
  if (!curSession()) sessionFile.active = sessionFile.sessions[0].id;
  applySession();
  renderSessions();
}

function renderSessions() {
  const box = $("sess-list");
  box.textContent = "";
  for (const s of sessionFile.sessions) {
    const row = document.createElement("div");
    row.className = "sess-row" + (s.id === sessionFile.active ? " on" : "");
    row.dataset.id = s.id;
    row.innerHTML =
      `<span class="sess-nm">${ESC(s.title || "新会话")}</span>` +
      `<span class="sess-tm">${relTime(s.updated_at)}</span>` +
      `<span class="sess-act">` +
      `<button class="link" data-act="rename">改名</button>` +
      `<button class="link" data-act="del">${delSessionId === s.id ? "确认删除" : "删除"}</button>` +
      `</span>`;
    box.append(row);
  }
  $("sess-title").textContent = curSession()?.title || "新会话";
}

function openPanel(open) {
  $("sess-panel").hidden = !open;
  if (open) renderSessions();
}

function switchSession(id) {
  if (sessionFile.active !== id) {
    sessionFile.active = id;
    persistSessions();
  }
  applySession();
  renderSessions();
  openPanel(false);
}

function createSession() {
  // 当前会话还是空的就只清草稿，避免连按新建堆出一串空会话
  const cur = curSession();
  if (cur && !cur.messages.length) {
    qEl.value = "";
    qEl.style.height = "auto";
    clearPendingImages();
    qEl.focus();
    return;
  }
  const s = newSessionObj();
  sessionFile.sessions.unshift(s);
  sessionFile.active = s.id;
  persistSessions();
  applySession();
  renderSessions();
  openPanel(false);
  qEl.focus();
}

function deleteSession(id) {
  if (delSessionId !== id) {
    delSessionId = id;
    renderSessions();
    setTimeout(() => {
      if (delSessionId === id) {
        delSessionId = "";
        renderSessions();
      }
    }, 3000);
    return;
  }
  delSessionId = "";
  sessionFile.sessions = sessionFile.sessions.filter((s) => s.id !== id);
  if (!sessionFile.sessions.length) sessionFile.sessions.push(newSessionObj());
  if (!curSession()) sessionFile.active = sessionFile.sessions[0].id;
  persistSessions();
  applySession();
  renderSessions();
}

function startRename(row, s) {
  const nm = row.querySelector(".sess-nm");
  const inp = document.createElement("input");
  inp.className = "sess-rename";
  inp.value = s.title || "";
  nm.replaceWith(inp);
  inp.focus();
  inp.select();
  let cancelled = false;
  inp.addEventListener("click", (e) => e.stopPropagation());
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      inp.blur();
    } else if (e.key === "Escape") {
      cancelled = true;
      inp.blur();
    }
  });
  inp.addEventListener("blur", () => {
    const v = inp.value.trim();
    if (!cancelled && v && v !== s.title) {
      s.title = cut(v, 40);
      s.updated_at = Date.now();
      persistSessions();
    }
    renderSessions();
  });
}

$("sess-btn").onclick = () => openPanel($("sess-panel").hidden);
$("sess-new").onclick = () => createSession();

$("sess-list").onclick = (e) => {
  const row = e.target.closest(".sess-row");
  if (!row) return;
  const s = sessionFile.sessions.find((x) => x.id === row.dataset.id);
  if (!s) return;
  const act = e.target.closest("button")?.dataset.act;
  if (act === "rename") return startRename(row, s);
  if (act === "del") return deleteSession(s.id);
  switchSession(s.id);
};

document.addEventListener("pointerdown", (e) => {
  if (!$("sess-panel").hidden && !e.target.closest("#sess-wrap")) openPanel(false);
});

// ---------- 图片粘贴 ----------

function renderPendingImages() {
  const bar = $("imgs-bar");
  bar.hidden = !pendingImages.length;
  bar.textContent = "";
  pendingImages.forEach((src, idx) => {
    const chip = document.createElement("div");
    chip.className = "img-chip";
    const img = document.createElement("img");
    img.src = src;
    const rm = document.createElement("button");
    rm.type = "button";
    rm.textContent = "×";
    rm.title = "移除图片";
    rm.onclick = () => {
      pendingImages.splice(idx, 1);
      renderPendingImages();
      qEl.focus();
    };
    chip.append(img, rm);
    bar.append(chip);
  });
}

function clearPendingImages() {
  if (!pendingImages.length) return;
  pendingImages = [];
  renderPendingImages();
}

// 读剪贴板图片为 data URL（CSP 仅允许 data:，不能用 blob:）；大图压到 1600px 以内免撑爆接口和 sessions.json
function readPastedImage(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onerror = () => reject(new Error("读取图片失败"));
    fr.onload = () => {
      const raw = String(fr.result || "");
      const img = new Image();
      img.onerror = () => resolve(raw);
      img.onload = () => {
        const maxSide = 1600;
        const side = Math.max(img.width, img.height);
        if (side <= maxSide && raw.length <= 600_000) return resolve(raw);
        const scale = side > maxSide ? maxSide / side : 1;
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(img.width * scale));
        c.height = Math.max(1, Math.round(img.height * scale));
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL("image/jpeg", 0.85));
      };
      img.src = raw;
    };
    fr.readAsDataURL(blob);
  });
}

document.addEventListener("paste", async (e) => {
  if (!settingsView.hidden) return;
  const items = e.clipboardData?.items;
  if (!items) return;
  const blobs = [];
  for (const it of items) {
    if (it.type && it.type.startsWith("image/")) {
      const f = it.getAsFile();
      if (f) blobs.push(f);
    }
  }
  if (!blobs.length) return;
  e.preventDefault();
  for (const blob of blobs) {
    if (pendingImages.length >= MAX_IMAGES) {
      statusEl.textContent = `最多附加 ${MAX_IMAGES} 张图片`;
      break;
    }
    try {
      pendingImages.push(await readPastedImage(blob));
    } catch {
      statusEl.textContent = "读取剪贴板图片失败";
    }
  }
  renderPendingImages();
  qEl.focus();
});

// ---------- 问答 ----------

async function send() {
  const prompt = qEl.value.trim();
  const imgs = pendingImages.slice();
  if (!prompt && !imgs.length) return;
  if (streaming) {
    // 正在生成时再按回车：停掉上一轮，直接发新问题，别让用户等
    invoke("stop_ask").catch(() => {});
    finishStream(streamText, "");
  }

  // 流式期间用户可能切会话，回答必须记回发起时那个会话；历史要在入库前截取，避免把本轮发两次
  const target = curSession();
  const history = sessionHistory();
  const p0 = prompt;
  qEl.value = "";
  qEl.style.height = "auto";
  clearPendingImages();
  setBusy(true);

  addMsgEl(bubble({ role: "user", content: p0, images: imgs }), true);
  // 立刻入库：流式中切走会话也不会丢掉这句提问
  recordTurn(target, p0, "", imgs);
  // 首字到达前先占位，避免点完发送像卡死
  streamEl = document.createElement("div");
  streamEl.className = "msg ai pending";
  const sbody = document.createElement("div");
  sbody.className = "body";
  // 末尾这个 div 是流式期间唯一需要重排的节点，前面固化的段落不再动
  const tail = document.createElement("div");
  tail.textContent = "思考中…";
  sbody.append(tail);
  streamEl.append(sbody);
  addMsgEl(streamEl, true);
  // 上游首字实测可能等 20 s+，把等待时长显出来，比一个静止的"思考中…"像活着
  const t0 = performance.now();
  const tick = setInterval(() => {
    if (!tail.isConnected) return clearInterval(tick);
    tail.textContent = `思考中… ${Math.round((performance.now() - t0) / 1000)}s`;
  }, 500);

  streamTarget = target;
  streamText = "";
  resetRender();

  const channel = new Channel();
  channel.onmessage = (ev) => {
    if (ev.t === "Delta") {
      if (streamText === "") clearInterval(tick);
      streamText += ev.v;
      if (streamEl) streamEl.classList.remove("pending");
      paintStream(false);
    } else if (ev.t === "Done") {
      finishStream(streamText, "");
    } else if (ev.t === "Error") {
      finishStream(streamText, ev.v);
      if (/API Key|服务商/.test(ev.v)) showSettings();
    }
  };

  try {
    await invoke("ask", { prompt: p0, images: imgs, history, channel });
  } catch (e) {
    finishStream(streamText, String(e));
  }
}

// 收尾：写回会话（可能已切走/删除），并把流式占位换成最终渲染
function finishStream(text, err) {
  const target = streamTarget;
  streamTarget = null;
  setBusy(false);
  // 停止/失败且没有内容时也要留一条记录，否则历史里会剩下孤立的提问
  const saved = text || (err ? "（出错：" + err + "）" : "（已停止）");
  if (target !== curSession()) {
    // 用户切走了：结果记回原会话，不动当前视图
    recordTurn(target, "", saved);
    return;
  }
  const box = streamEl;
  streamEl = null;
  if (!box) return;
  box.classList.remove("pending");
  const body = box.querySelector(".body");
  if (err) {
    body.innerHTML = text ? md(text) : "";
    const e = document.createElement("p");
    e.className = "err";
    e.textContent = err;
    body.append(e);
  } else if (text) {
    body.innerHTML = md(text);
  } else {
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = saved;
    body.replaceChildren(p);
  }
  // 提问已即时入库，这里只补回答；停止/出错也存已生成的部分
  recordTurn(target, "", saved);
  box.append(msgActs(() => text || saved));
  scrollDown(true);
}

function recordTurn(s, prompt, answer, images) {
  if (!s || !sessionFile.sessions.includes(s)) return;
  if (s.title === "新会话" && (prompt || images?.length)) {
    s.title = prompt ? cut(prompt, 20) : "图片提问";
  }
  if (prompt || images?.length) {
    const turn = { role: "user", content: prompt };
    if (images?.length) turn.images = images;
    s.messages.push(turn);
  }
  if (answer) s.messages.push({ role: "assistant", content: answer });
  s.updated_at = Date.now();
  persistSessions();
  renderSessions();
}

function copyText(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
  } finally {
    ta.remove();
  }
}

// ---------- 服务商 ----------

function setTestState(text, kind) {
  const el = $("test-state");
  el.className = kind || "muted";
  el.textContent = text;
}

// ---------- 更新 ----------

// 启动静默检查发现的新版放在这里，等用户打开设置页时再呈现
let updateInfo = null;

function setUpdateState(text, kind) {
  const el = $("update-state");
  el.className = kind || "muted";
  el.textContent = text;
}

const fmtSize = (n) => ((Number(n) || 0) / 1048576).toFixed(1) + " MB";

function renderUpdate(info) {
  updateInfo = info;
  setUpdateState(`发现 v${info.version}，${fmtSize(info.size)}，`, "ok");
  const btn = $("do-update");
  btn.textContent = "下载并重启";
  btn.hidden = false;
}

// 用按钮的 disabled 兼作重入锁：所有分支都在 finally 里复位
async function checkForUpdate() {
  const btn = $("check-update");
  if (btn.disabled) return;
  btn.textContent = "检查中…";
  btn.disabled = true;
  $("do-update").hidden = true;
  updateInfo = null;
  try {
    const info = await invoke("check_update");
    if (info) renderUpdate(info);
    else setUpdateState("已是最新版本", "ok");
  } catch (e) {
    setUpdateState(cut(String(e), 60), "err");
  } finally {
    btn.textContent = "检查更新";
    btn.disabled = false;
  }
}

async function installUpdate() {
  const btn = $("do-update");
  if (!updateInfo || btn.disabled) return;
  btn.textContent = "下载中…";
  btn.disabled = true;
  try {
    await invoke("install_update", { info: updateInfo });
    setUpdateState("已下载，正在重启…", "ok");
  } catch (e) {
    setUpdateState(`更新失败：${cut(String(e), 60)}`, "err");
    btn.textContent = "下载并重启";
    btn.disabled = false;
  }
}

function saveConfigNow() {
  clearTimeout(persistTimer);
  persistTimer = 0;
  // 钉住是后端内核态（失焦判定用），set_config 会整份覆盖，这里补回真值
  return invoke("set_config", { config: { ...config, pinned } }).catch((e) => {
    setTestState(`配置保存失败：${String(e).slice(0, 60)}`, "err");
  });
}

function scheduleSaveConfig() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(saveConfigNow, 400);
}

function renderCards() {
  paintThinkBar();
  const box = $("provider-cards");
  box.textContent = "";
  for (const p of config.providers) {
    const pre = presetForProvider(p);
    const card = document.createElement("div");
    card.className = "card" + (p.id === config.active ? " on" : "") + (p.id === editId ? " editing" : "");
    card.dataset.id = p.id;
    card.innerHTML =
      `<span class="badge">${ESC((pre && pre.initial) || (p.name || "?")[0])}</span>` +
      `<span class="cbody"><span class="cname">${ESC(p.name || "未命名")}</span>` +
      `<span class="cmeta">${ESC(p.model || "未指定模型")}</span></span>` +
      (p.id === config.active ? '<span class="tag">使用中</span>' : "") +
      `<span class="cact">` +
      `<button class="link" data-act="edit">编辑</button>` +
      `<button class="link" data-act="del">${delArmedId === p.id ? "确认删除" : "删除"}</button>` +
      `</span>`;
    // 品牌色用 CSSOM 赋值：CSP style-src 'self' 会拦内联 style 属性
    card.querySelector(".badge").style.background = pre ? pre.color : "#4c8dff";
    box.append(card);
  }
}

$("provider-cards").onclick = async (e) => {
  const card = e.target.closest(".card");
  if (!card) return;
  const id = card.dataset.id;
  const act = e.target.closest("button")?.dataset.act;

  if (act === "del") {
    if (config.providers.length <= 1) return setTestState("至少保留一个服务商", "err");
    if (delArmedId !== id) {
      delArmedId = id;
      renderCards();
      setTimeout(() => {
        if (delArmedId === id) {
          delArmedId = "";
          renderCards();
        }
      }, 3000);
      return;
    }
    delArmedId = "";
    config.providers = config.providers.filter((p) => p.id !== id);
    if (!providerById(config.active)) config.active = config.providers[0].id;
    if (editId === id) editId = config.active;
    await saveConfigNow();
    renderCards();
    openEdit(editId);
    return;
  }

  if (act === "edit") return openEdit(id);

  if (config.active !== id) {
    config.active = id;
    editId = id;
    await saveConfigNow();
    renderCards();
  }
  openEdit(id);
};

function renderCatalog() {
  const q = $("catalog-q").value.trim().toLowerCase();
  const box = $("catalog-list");
  box.textContent = "";
  const list = PRESETS.filter(
    (x) => !q || [x.name, x.key, x.home, x.base_url].join(" ").toLowerCase().includes(q),
  );
  if (!list.length) {
    box.innerHTML = '<div class="catalog-empty">没有匹配的服务商</div>';
    return;
  }
  for (const x of list) {
    const item = document.createElement("button");
    item.className = "catalog-item";
    item.dataset.key = x.key;
    item.innerHTML =
      `<span class="badge">${ESC(x.initial)}</span>` +
      `<span class="cbody"><span class="cname">${ESC(x.name)}</span>` +
      `<span class="cmeta">${ESC(x.base_url || "自行填写地址")}</span></span>`;
    item.querySelector(".badge").style.background = x.color;
    box.append(item);
  }
}

$("add-provider").onclick = () => {
  const cat = $("catalog");
  cat.hidden = !cat.hidden;
  if (!cat.hidden) {
    $("catalog-q").value = "";
    renderCatalog();
    $("catalog-q").focus();
  }
};

$("catalog-q").addEventListener("input", renderCatalog);

$("catalog-list").onclick = async (e) => {
  const item = e.target.closest(".catalog-item");
  if (!item) return;
  const preset = PRESETS.find((x) => x.key === item.dataset.key);
  if (!preset) return;
  const p = {
    id: newId(),
    name: preset.name,
    protocol: preset.protocol,
    base_url: preset.base_url,
    model: preset.models[0] || "",
  };
  config.providers.push(p);
  config.active = p.id;
  await saveConfigNow();
  $("catalog").hidden = true;
  renderCards();
  openEdit(p.id);
};

const PROTO_NAME = { openai: "OpenAI 兼容", anthropic: "Anthropic", gemini: "Gemini" };

// 思考档位按协议可选值不同：OpenAI 系靠 reasoning_effort（部分模型不接受 none），
// 另两家只有「关 / 不干预」两种，所以默认一律不发参数。
const THINKING_OPTS = {
  openai: [
    ["", "跟随服务商默认"],
    ["auto", "自动（按问题难度）"],
    ["low", "低（最快）"],
    ["medium", "中"],
    ["high", "高"],
  ],
  anthropic: [
    ["", "跟随服务商默认"],
    ["auto", "自动（按问题难度）"],
    ["off", "关闭"],
  ],
  gemini: [
    ["", "跟随服务商默认"],
    ["auto", "自动（按问题难度）"],
    ["off", "关闭"],
  ],
};
const THINKING_HINT = {
  openai: "自动：短问题用 low，长问题或分析类问题用 medium。不支持该档位的模型会报错，报错就改回默认。",
  anthropic: "自动：简短问题关闭思考，长问题或分析类问题跟随默认。关闭后模型直接作答。",
  gemini: "自动：简短问题把思考预算设为 0，其余跟随默认。",
};

// 协议不同可选值不同，缓存 key 带上当前值，切服务商/改档位都能重画
function paintThinking(sel, proto, want, hint) {
  const key = `${proto}|${want}`;
  if (sel.dataset.key !== key) {
    sel.dataset.key = key;
    sel.textContent = "";
    for (const [v, label] of THINKING_OPTS[proto] || THINKING_OPTS.openai) sel.append(new Option(label, v));
    sel.value = want;
  }
  if (hint) hint.textContent = THINKING_HINT[proto] || "";
}

function fillThinking(proto, want) {
  paintThinking($("s-thinking"), proto, want, $("thinking-hint"));
}

// 顶栏档位改的是当前服务商，与设置页同一个字段，落盘走同一条 set_config
function paintThinkBar() {
  const p = activeProvider();
  const sel = $("think-sel");
  sel.hidden = !p;
  if (p) paintThinking(sel, p.protocol, p.thinking || "");
}

$("think-sel").onchange = () => {
  const p = activeProvider();
  if (!p) return;
  p.thinking = $("think-sel").value;
  paintThinkBar();
  if (editId === p.id) fillThinking(p.protocol, p.thinking);
  if (!streaming) statusEl.textContent = idleStatus();
  saveConfigNow();
};

function fillModelDatalist(names) {
  const dl = $("model-list");
  dl.textContent = "";
  for (const m of names) dl.append(new Option(m, m));
}

function updateProtoLine() {
  const proto = $("s-protocol").value;
  fillThinking(proto, $("s-thinking").value);
  $("proto-line").textContent = `协议：${PROTO_NAME[proto]}（${manualProto ? "已手动指定" : "自动识别"}）`;
  const h = PRESETS.find((x) => x.protocol === proto);
  if (!$("s-base").value.trim()) $("s-base").placeholder = h?.base_url || "";
  if (!$("s-model").value.trim()) $("s-model").placeholder = h?.models?.[0] || "";
}

function openEdit(id) {
  const p = providerById(id);
  if (!p) {
    $("edit").hidden = true;
    editId = "";
    return;
  }
  editId = p.id;
  manualProto = p.protocol !== inferProtocol(p.base_url);
  fetchedModels = false;
  $("edit").hidden = false;
  $("s-name").value = p.name;
  $("s-base").value = p.base_url;
  $("s-model").value = p.model;
  $("s-protocol").value = p.protocol;
  fillThinking(p.protocol, p.thinking || "");
  $("s-key").value = "";
  $("model-hint").textContent = "";
  fillModelDatalist(presetForProvider(p)?.models || []);
  updateProtoLine();
  setTestState("", "muted");
  $("key-state").textContent = "· 检查中";
  $("s-key").placeholder = "留空则不修改";
  invoke("key_status", { providerId: p.id })
    .then((ok) => {
      if (editId !== p.id) return;
      $("key-state").textContent = ok ? "· 已保存" : "· 未设置";
      $("s-key").placeholder = ok ? "已保存，留空则不修改" : "粘贴 API Key";
      if (ok && !p.model) autoFetchModels();
    })
    .catch(() => {
      $("key-state").textContent = "";
    });
}

// 模型为空且已有（或正在输入）Key 时自动拉一次列表，失败只留灰色提示
async function autoFetchModels() {
  const p = providerById(editId);
  if (!p || fetchedModels || p.model) return;
  fetchedModels = true;
  try {
    const list = await invoke("list_models", { provider: p, key: $("s-key").value.trim() });
    if (editId !== p.id) return;
    if (list.length) fillModelDatalist(list);
    $("model-hint").textContent = `已获取 ${list.length} 个模型，可下拉挑选`;
  } catch (e) {
    if (editId !== p.id) return;
    $("model-hint").textContent = "无法获取模型列表，请手动填写模型名";
  }
}

function applyEdits() {
  const p = providerById(editId);
  if (!p || $("edit").hidden) return null;
  p.name = $("s-name").value.trim() || p.name || "未命名";
  p.base_url = $("s-base").value.trim();
  p.model = $("s-model").value.trim();
  p.protocol = $("s-protocol").value;
  p.thinking = $("s-thinking").value;
  paintThinkBar();
  return p;
}

$("edit").addEventListener("input", (e) => {
  if (e.target.id === "s-base" && !manualProto) {
    $("s-protocol").value = inferProtocol($("s-base").value);
  }
  if (e.target.id === "s-model") $("model-hint").textContent = "";
  updateProtoLine();
  applyEdits();
  renderCards();
  scheduleSaveConfig();
  if (e.target.id === "s-key" && $("s-key").value.trim()) {
    clearTimeout(keyTimer);
    keyTimer = setTimeout(autoFetchModels, 700);
  }
});

$("edit").addEventListener("change", (e) => {
  if (e.target.id === "s-protocol") manualProto = true;
  else if (e.target.id !== "s-thinking") return;
  updateProtoLine();
  applyEdits();
  scheduleSaveConfig();
});

$("s-models").onclick = async () => {
  const p = applyEdits();
  if (!p) return;
  const btn = $("s-models");
  btn.disabled = true;
  $("model-hint").textContent = "拉取中…";
  try {
    const list = await invoke("list_models", { provider: p, key: $("s-key").value.trim() });
    if (editId !== p.id) return;
    fillModelDatalist(list);
    $("model-hint").textContent = `已获取 ${list.length} 个模型，点模型框可挑选`;
  } catch (e) {
    $("model-hint").textContent = `无法获取列表，请手动填写模型名 · ${String(e).slice(0, 60)}`;
  } finally {
    btn.disabled = false;
  }
};

$("save").onclick = async () => {
  const p = applyEdits();
  if (!p) return;
  if (!p.base_url || !p.model) {
    setTestState("接口地址和模型不能为空", "err");
    return;
  }
  setTestState("保存中…");
  await saveConfigNow();
  const key = $("s-key").value.trim();
  if (key) {
    try {
      await invoke("set_key", { providerId: p.id, key });
    } catch (e) {
      // 凭据写入失败时保留输入框里的 Key，不静默卡在「保存中…」
      setTestState(`保存 Key 失败：${String(e).slice(0, 60)}`, "err");
      return;
    }
    $("s-key").value = "";
  }
  const ok = await invoke("key_status", { providerId: p.id }).catch(() => false);
  $("key-state").textContent = ok ? "· 已保存" : "· 未设置";
  $("s-key").placeholder = ok ? "已保存，留空则不修改" : "粘贴 API Key";

  setTestState("测试中…");
  let r;
  try {
    r = await invoke("test_connection", { provider: p, key });
  } catch (e) {
    setTestState(String(e), "err");
    return;
  }
  const ms = r.ok && r.latencyMs ? ` · ${r.latencyMs}ms` : "";
  if (!r.ok) {
    setTestState(`✕ ${r.message}${ms}`, "err");
    return;
  }
  setTestState(`✓ ${r.message}${ms}`, "ok");
  setTimeout(() => {
    showAsk();
    statusEl.textContent = "已保存";
  }, 1200);
};

// ---------- 视图切换 ----------

let appVersion = ""; // app_version 只读一次，更新页与关于页共用
let windowPaneLoaded = false;
let aboutPaneLoaded = false;
// 三组快捷键共用一套录制/保存流程：字段 id → 输入框 / 录制按钮 / config 键
const HOTKEY_FIELDS = {
  hotkey: { input: "hotkey-input", record: "hotkey-record", key: "hotkey" },
  newkey: { input: "newkey-input", record: "newkey-record", key: "new_hotkey" },
  pinkey: { input: "pinkey-input", record: "pinkey-record", key: "pin_hotkey" },
};
let recordingField = null; // 正在录制的字段，null 表示空闲
const recorded = { hotkey: "", newkey: "", pinkey: "" }; // 录到但尚未保存的值

function showPane(name) {
  for (const b of document.querySelectorAll(".snav-btn"))
    b.classList.toggle("on", b.dataset.pane === name);
  for (const p of document.querySelectorAll("#settings .pane")) p.hidden = p.dataset.pane !== name;
  $("settings-hint").hidden = name !== "providers";
  document.querySelector(".panes").scrollTop = 0;
  if (recordingField && name !== "hotkey") stopRecording();
  if (name === "window" && !windowPaneLoaded) renderWindowPane();
  if (name === "about") renderAboutPane();
}

function setHotkeyHint(text, kind) {
  const el = $("hotkey-hint");
  el.className = kind || "muted";
  el.textContent = text;
}

function renderHotkey() {
  for (const [field, d] of Object.entries(HOTKEY_FIELDS)) {
    if (recordingField !== field) $(d.input).value = config[d.key] || "";
  }
  setHotkeyHint("");
  $("about-hotkey").textContent = config.hotkey || "未设置";
}

// 修饰键单独按下不生成结果，等主键
function hotkeyFromEvent(e) {
  const mods = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super"); // Rust 只认 Super/CMD，不认 Meta
  let key = e.key;
  if (["Control", "Alt", "Shift", "Meta"].includes(key)) return "";
  // 字母数字统一大驼峰：parse_key 认的是 Q 而不是 event.code 的 KeyQ 形式
  if (key === " ") key = "Space";
  else if (key.length === 1) key = key.toUpperCase();
  else {
    const named = { ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right" };
    key = named[key] || key;
  }
  return [...mods, key].join("+");
}

// 把 hotkeyFromEvent 格式的串（"Ctrl+Shift+P"）和当前按键比对；多按了修饰键不算命中
function matchesHotkey(e, hk) {
  const parts = String(hk || "").split("+");
  const key = parts.pop();
  if (!key) return false;
  const has = (names) => parts.some((m) => names.includes(m.toLowerCase()));
  if (e.ctrlKey !== has(["ctrl", "control"])) return false;
  if (e.altKey !== has(["alt"])) return false;
  if (e.shiftKey !== has(["shift"])) return false;
  if (e.metaKey !== has(["super", "meta", "win", "cmd"])) return false;
  const norm = (k) => (k === " " ? "Space" : k === "Esc" ? "Escape" : k.length === 1 ? k.toUpperCase() : k);
  return norm(e.key) === norm(key);
}

function stopRecording() {
  const field = recordingField;
  if (!field) return;
  recordingField = null;
  const d = HOTKEY_FIELDS[field];
  $(d.input).classList.remove("recording");
  $(d.record).textContent = "录制";
  $(d.input).value = config[d.key] || "";
  setHotkeyHint("");
}

function startRecording(field) {
  recorded[field] = "";
  recordingField = field;
  const d = HOTKEY_FIELDS[field];
  $(d.input).value = "请按下组合键…";
  $(d.input).classList.add("recording");
  $(d.record).textContent = "取消";
  setHotkeyHint("按 Esc 取消录制", "muted");
}

for (const [field, d] of Object.entries(HOTKEY_FIELDS)) {
  $(d.record).onclick = () => {
    if (recordingField === field) return stopRecording();
    stopRecording();
    startRecording(field);
  };
}

// 捕获阶段才抢得到 Ctrl+Shift+Space：默认处理器里 Electron/WebView 会先吃掉
window.addEventListener(
  "keydown",
  (e) => {
    if (!recordingField) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") return stopRecording();
    const hk = hotkeyFromEvent(e);
    if (!hk) return; // 只按了修饰键，继续等主键
    const d = HOTKEY_FIELDS[recordingField];
    recorded[recordingField] = hk;
    recordingField = null;
    $(d.input).value = hk;
    $(d.input).classList.remove("recording");
    $(d.record).textContent = "录制";
    setHotkeyHint("点保存生效", "muted");
  },
  true,
);

// 录制时上面的捕获监听已 stopPropagation，全局 Esc 隐藏窗口不会跟着触发
$("hotkey-save").onclick = async () => {
  if (recordingField) return setHotkeyHint("先按下组合键再保存", "muted");
  const next = {};
  for (const [field, d] of Object.entries(HOTKEY_FIELDS)) {
    next[d.key] = recorded[field] || $(d.input).value.trim() || config[d.key] || "";
  }
  if (!next.hotkey) return setHotkeyHint("请先录制全局热键", "muted");
  const all = [next.hotkey, next.new_hotkey, next.pin_hotkey];
  if (new Set(all).size < all.length) return setHotkeyHint("三组快捷键不能相同", "err");
  const globalChanged = next.hotkey !== config.hotkey;
  const inAppChanged = next.new_hotkey !== config.new_hotkey || next.pin_hotkey !== config.pin_hotkey;
  if (!globalChanged && !inAppChanged) return setHotkeyHint("没有改动", "muted");
  const btn = $("hotkey-save");
  btn.disabled = true;
  try {
    if (globalChanged) next.hotkey = (await invoke("set_hotkey", { hotkey: next.hotkey })) || next.hotkey;
    Object.assign(config, next);
    // 不同步 config 的话下一次 set_config 会把旧值写回去覆盖
    await saveConfigNow();
    for (const f of Object.keys(recorded)) recorded[f] = "";
    renderHotkey();
    if (!streaming) statusEl.textContent = idleStatus();
    setHotkeyHint("已生效，无需重启", "ok");
  } catch (e) {
    setHotkeyHint(String(e), "err");
  } finally {
    btn.disabled = false;
  }
};

function setWindowHint(text, kind) {
  const el = $("window-hint");
  el.className = kind || "muted";
  el.textContent = text;
}

async function renderWindowPane() {
  windowPaneLoaded = true;
  try {
    $("autostart").checked = await invoke("get_autostart");
  } catch (e) {
    setWindowHint(`无法读取开机自启状态：${cut(String(e), 60)}`, "err");
  }
}

function renderAboutPane() {
  $("about-version").textContent = appVersion ? "v" + appVersion : "未知";
  $("about-hotkey").textContent = config.hotkey || "未设置";
  if (aboutPaneLoaded) return;
  aboutPaneLoaded = true;
  invoke("config_dir")
    .then((dir) => ($("config-dir").value = dir))
    .catch(() => ($("config-dir").value = "读取失败"));
}

$("autostart").onchange = async (e) => {
  const box = e.target;
  const want = box.checked;
  try {
    await invoke("set_autostart", { enabled: want });
    setWindowHint(want ? "已开启开机自启" : "已关闭开机自启", "ok");
  } catch (err) {
    box.checked = !want; // 失败回滚，别让勾选状态谎报成功
    setWindowHint(`设置失败：${cut(String(err), 60)}`, "err");
  }
};

$("reset-window").onclick = async () => {
  const btn = $("reset-window");
  btn.disabled = true;
  try {
    await invoke("reset_window");
    setWindowHint("已重置", "ok");
  } catch (e) {
    setWindowHint(`重置失败：${cut(String(e), 60)}`, "err");
  } finally {
    btn.disabled = false;
  }
};

$("copy-dir").onclick = () => {
  copyText($("config-dir").value);
  const btn = $("copy-dir");
  btn.textContent = "已复制";
  setTimeout(() => (btn.textContent = "复制"), 1200);
};

document.querySelector(".snav").onclick = (e) => {
  const b = e.target.closest(".snav-btn");
  if (b) showPane(b.dataset.pane);
};

function showSettings() {
  askView.hidden = true;
  settingsView.hidden = false;
  invoke("set_view", { settings: true }).catch(() => {});
  openPanel(false);
  if (updateInfo) renderUpdate(updateInfo);
  showPane("providers");
  renderCards();
  if (editId) openEdit(editId);
  else if (activeProvider()) openEdit(config.active);
  else $("edit").hidden = true;
  renderHotkey();
}

// 离开设置页前把未落盘的编辑补存，避免「改了没保存就切换」丢数据
async function leaveSettings() {
  if (applyEdits()) await saveConfigNow();
  settingsView.hidden = true;
  askView.hidden = false;
  invoke("set_view", { settings: false }).catch(() => {});
  qEl.focus();
}

function showAsk() {
  leaveSettings();
}

async function loadConfig() {
  try {
    config = await invoke("get_config");
    if (!streaming) statusEl.textContent = idleStatus();
  } catch (e) {
    statusEl.textContent = "读取配置失败";
    return;
  }
  pinned = !!config.pinned;
  paintPin();
  paintThinkBar();
  const p = activeProvider();
  const ok = p ? await invoke("key_status", { providerId: p.id }).catch(() => false) : false;
  if (!ok) showSettings();
}

$("close").onclick = () => {
  applyEdits();
  saveConfigNow();
  invoke("hide_window");
};
$("settings-btn").onclick = showSettings;
$("back").onclick = () => leaveSettings();
$("snav-back").onclick = () => leaveSettings();
$("check-update").onclick = checkForUpdate;
$("do-update").onclick = installUpdate;

invoke("app_version")
  .then((v) => {
    appVersion = v;
    $("app-version").textContent = `当前版本 v${v}`;
    $("about-version").textContent = `v${v}`;
  })
  .catch(() => {
    $("app-version").textContent = "当前版本未知";
    $("about-version").textContent = "未知";
  });

function paintPin() {
  const b = $("pin");
  b.classList.toggle("on", pinned);
  b.title = pinned ? "已钉住：失焦不隐藏（点击取消）" : "钉住窗口：失焦也不隐藏";
  b.textContent = pinned ? "📌" : "📍";
}

function togglePin() {
  pinned = !pinned;
  paintPin();
  invoke("set_pinned", { pinned }).catch(() => {});
  statusEl.textContent = pinned ? "已钉住：切走窗口也不消失" : "已取消钉住";
}
$("pin").onclick = togglePin;

$("jump").onclick = () => scrollDown(true);

threadEl.addEventListener("scroll", updateJump);

$("stop").onclick = () => {
  // 后端停下后不再发 Done，前端自己收尾
  invoke("stop_ask").catch(() => {});
  finishStream(streamText, "");
};

qEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});

qEl.addEventListener("input", () => {
  qEl.style.height = "auto";
  qEl.style.height = Math.min(qEl.scrollHeight, 150) + "px";
});

document.addEventListener("keydown", (e) => {
  if (matchesHotkey(e, config.pin_hotkey)) {
    e.preventDefault();
    return togglePin();
  }
  if (matchesHotkey(e, config.new_hotkey)) {
    e.preventDefault();
    if (!settingsView.hidden) leaveSettings();
    return createSession();
  }
  if (e.key === "Escape") {
    e.preventDefault();
    if (!$("sess-panel").hidden) return openPanel(false);
    invoke("hide_window");
  }
});

listen("goto-settings", () => {
  showSettings();
});

listen("update-check", () => {
  showSettings();
  showPane("update");
  checkForUpdate();
});

// 静默发现新版时不打断当前提问，只在设置页可见时直接渲染
listen("update-available", (event) => {
  const info = event.payload;
  if (!info || !info.version) return;
  if (settingsView.hidden) updateInfo = info;
  else {
    showPane("update");
    renderUpdate(info);
  }
});

loadConfig();
loadSessions();
