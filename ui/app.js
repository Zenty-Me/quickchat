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

function md(src) {
  // 库没加载时退化成纯文本转义，不至于白屏
  if (!markedLib || !purifyLib) return `<p>${ESC(src).replace(/\n/g, "<br>")}</p>`;
  // marked 输出统一过 DOMPurify：模型返回的 HTML 会直接塞进 innerHTML
  return purifyLib.sanitize(markedLib.parse(src, { breaks: true, gfm: true }));
}

// 上下文与界面显示都是这一份消息，只截最后 6 条交给 ask
const sessionHistory = () => (curSession()?.messages || []).slice(-6);

// 一条消息 = .msg(.me|.ai) > .body(.md) + .acts(复制等)
function bubble(m) {
  const el = document.createElement("div");
  el.className = "msg " + (m.role === "user" ? "me" : "ai");
  const body = document.createElement("div");
  body.className = "body";
  if (m.role === "user") body.textContent = m.content;
  else body.innerHTML = md(m.content);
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

// 流式每帧重排整段回答，长答案下拖垮滚动：只按 ~60ms 节流
let renderTimer = 0;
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
  streamEl.querySelector(".body").innerHTML = md(streamText);
  if (stick) threadEl.scrollTop = threadEl.scrollHeight;
}

function addMsgEl(el, force) {
  const stick = atBottom();
  threadEl.append(el);
  if (force || stick) threadEl.scrollTop = threadEl.scrollHeight;
}

function clearThread() {
  threadEl.textContent = "";
  streamEl = null;
  streamText = "";
  errorText = "";
  $("stop").hidden = true;
}

// 切会话/唤起时整段重绘当前会话
function applySession() {
  clearThread();
  qEl.value = "";
  const s = curSession();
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
  if (cur && !cur.messages.length) return applySession();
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

// ---------- 问答 ----------

async function send() {
  const prompt = qEl.value.trim();
  if (!prompt) return;
  if (streaming) {
    // 正在生成时再按回车：停掉上一轮，直接发新问题，别让用户等
    invoke("stop_ask").catch(() => {});
    finishStream(streamText, "");
  }

  // 流式期间用户可能切会话，回答必须记回发起时那个会话
  const target = curSession();
  const p0 = prompt;
  qEl.value = "";
  qEl.style.height = "auto";
  setBusy(true);

  addMsgEl(bubble({ role: "user", content: p0 }), true);
  // 立刻入库：流式中切走会话也不会丢掉这句提问
  recordTurn(target, p0, "");
  // 首字到达前先占位，避免点完发送像卡死
  streamEl = document.createElement("div");
  streamEl.className = "msg ai pending";
  const sbody = document.createElement("div");
  sbody.className = "body";
  sbody.textContent = "思考中…";
  streamEl.append(sbody);
  addMsgEl(streamEl, true);

  streamTarget = target;
  streamText = "";

  const channel = new Channel();
  channel.onmessage = (ev) => {
    if (ev.t === "Delta") {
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
    await invoke("ask", { prompt: p0, history: sessionHistory(), channel });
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

function recordTurn(s, prompt, answer) {
  if (!s || !sessionFile.sessions.includes(s)) return;
  if (s.title === "新会话" && prompt) s.title = cut(prompt, 20);
  if (prompt) s.messages.push({ role: "user", content: prompt });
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

function fillModelDatalist(names) {
  const dl = $("model-list");
  dl.textContent = "";
  for (const m of names) dl.append(new Option(m, m));
}

function updateProtoLine() {
  const proto = $("s-protocol").value;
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
  if (e.target.id !== "s-protocol") return;
  manualProto = true;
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
