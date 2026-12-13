const { invoke, Channel } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

import { PRESETS, inferProtocol, presetForProvider } from "./presets.js";

const $ = (id) => document.getElementById(id);
const qEl = $("q");
const answerEl = $("answer");
const actionsEl = $("actions");
const statusEl = $("status");
const askView = $("ask");
const settingsView = $("settings");

let config = { hotkey: "", active: "", providers: [] };
let sessionFile = { active: "", sessions: [] };
let streaming = false;
let lastAnswer = "";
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
// ask 的上下文始终来自当前会话，避免「切走再切回丢历史」
const sessionHistory = () => (curSession()?.messages || []).slice(-6);

const ESC = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function md(src) {
  const blocks = [];
  let text = ESC(src).replace(/```(\w*)\n([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push(`<pre><code>${code.replace(/\n$/, "")}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });

  text = text
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/^###\s+(.*)$/gm, "<h3>$1</h3>")
    .replace(/^##\s+(.*)$/gm, "<h2>$1</h2>")
    .replace(/^#\s+(.*)$/gm, "<h1>$1</h1>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank">$1</a>');

  text = text.replace(/(?:^|\n)((?:(?:[-*]|\d+\.)\s+.*(?:\n|$))+)/g, (m, list) => {
    const lines = list.trim().split("\n");
    const tag = /^\d+\./.test(lines[0]) ? "ol" : "ul";
    const items = lines.map((l) => `<li>${l.replace(/^(?:[-*]|\d+\.)\s+/, "")}</li>`).join("");
    return `\n<${tag}>${items}</${tag}>`;
  });

  text = text.replace(/(?:^|\n)((?:&gt;\s?.*(?:\n|$))+)/g, (m, q) => {
    const body = q.trim().split("\n").map((l) => l.replace(/^&gt;\s?/, "")).join("<br>");
    return `\n<blockquote>${body}</blockquote>`;
  });

  text = text
    .split(/\n{2,}/)
    .map((p) =>
      /^\s*<(!?h\d|ul|ol|pre|blockquote)/.test(p) || /^\s*\u0000\d+\u0000\s*$/.test(p)
        ? p
        : `<p>${p.replace(/\n/g, "<br>")}</p>`,
    )
    .join("");

  return text.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[Number(i)]);
}

function render(text) {
  answerEl.hidden = false;
  answerEl.innerHTML = md(text);
  answerEl.scrollTop = answerEl.scrollHeight;
}

function resetView() {
  answerEl.hidden = true;
  answerEl.textContent = "";
  actionsEl.hidden = true;
  lastAnswer = "";
  statusEl.textContent = "Enter 发送 · Shift+Enter 换行 · Esc 隐藏";
}

function setBusy(busy) {
  streaming = busy;
  statusEl.textContent = busy ? "生成中…" : "Enter 发送 · Shift+Enter 换行 · Esc 隐藏";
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

// 把当前会话的最后一条回答放回 #answer，切回旧会话能看到上次答到哪
function applySession() {
  resetView();
  qEl.value = "";
  const s = curSession();
  if (!s) return;
  const last = [...s.messages].reverse().find((m) => m.role === "assistant");
  if (last && last.content) {
    lastAnswer = last.content;
    render(last.content);
    actionsEl.hidden = false;
  }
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
  if (!prompt || streaming) return;

  // 流式期间用户可能切会话，回答必须记回发起时那个会话
  const target = curSession();
  // 提问与答案留在 send 的闭包里：resetView() 可能流式中途被触发（prefill/切会话），清不到它们
  const p0 = prompt;
  let acc = "";
  qEl.value = "";
  answerEl.hidden = false;
  answerEl.textContent = "";
  actionsEl.hidden = true;
  lastAnswer = "";
  setBusy(true);

  const channel = new Channel();
  channel.onmessage = (ev) => {
    if (ev.t === "Delta") {
      acc += ev.v;
      lastAnswer = acc;
      render(acc);
    } else if (ev.t === "Done") {
      setBusy(false);
      if (acc) {
        // acc 才是权威答案：中途 resetView 可能已清空 lastAnswer，复制按钮还要用它
        lastAnswer = acc;
        recordTurn(target, p0, acc);
        // 回答期间用户切走了：不把旧会话的回答写进新会话的视图
        if (target !== curSession()) {
          const draft = qEl.value;
          applySession();
          qEl.value = draft;
        } else actionsEl.hidden = false;
      } else {
        actionsEl.hidden = false;
        render("（空回答）");
      }
    } else if (ev.t === "Error") {
      setBusy(false);
      // 与 Done 一致：错误不写进用户已经切过去的会话，但仍要告知失败
      if (target !== curSession()) {
        const draft = qEl.value;
        applySession();
        qEl.value = draft;
        statusEl.textContent = "上一会话请求失败";
      } else {
        answerEl.hidden = false;
        answerEl.innerHTML = `<p class="err">${ESC(ev.v)}</p>`;
      }
      if (/API Key|服务商/.test(ev.v)) showSettings();
    }
  };

  try {
    await invoke("ask", { prompt, history: sessionHistory(), channel });
  } catch (e) {
    setBusy(false);
    answerEl.hidden = false;
    answerEl.innerHTML = `<p class="err">${ESC(String(e))}</p>`;
  }
}

function recordTurn(s, prompt, answer) {
  // 会话可能在回答期间被删除：别写进已脱离列表的对象
  if (!s || !sessionFile.sessions.includes(s)) return;
  if (s.title === "新会话" && prompt) s.title = cut(prompt, 20);
  s.messages.push({ role: "user", content: prompt }, { role: "assistant", content: answer });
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
  return invoke("set_config", { config }).catch((e) => {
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
let recordingHotkey = false;
let recordedHotkey = "";

function showPane(name) {
  for (const b of document.querySelectorAll(".snav-btn"))
    b.classList.toggle("on", b.dataset.pane === name);
  for (const p of document.querySelectorAll("#settings .pane")) p.hidden = p.dataset.pane !== name;
  $("settings-hint").hidden = name !== "providers";
  document.querySelector(".panes").scrollTop = 0;
  if (recordingHotkey && name !== "hotkey") stopRecording();
  if (name === "window" && !windowPaneLoaded) renderWindowPane();
  if (name === "about") renderAboutPane();
}

function setHotkeyHint(text, kind) {
  const el = $("hotkey-hint");
  el.className = kind || "muted";
  el.textContent = text;
}

function renderHotkey() {
  if (!recordingHotkey) $("hotkey-input").value = config.hotkey || "";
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

function stopRecording() {
  recordingHotkey = false;
  $("hotkey-input").classList.remove("recording");
  $("hotkey-record").textContent = "录制";
  $("hotkey-input").value = recordedHotkey || config.hotkey || "";
}

function startRecording() {
  recordingHotkey = true;
  recordedHotkey = "";
  $("hotkey-input").value = "请按下组合键…";
  $("hotkey-input").classList.add("recording");
  $("hotkey-record").textContent = "取消";
  setHotkeyHint("按 Esc 取消录制", "muted");
}

$("hotkey-record").onclick = () => {
  if (recordingHotkey) {
    stopRecording();
    setHotkeyHint("");
  } else startRecording();
};

// 捕获阶段才抢得到 Ctrl+Shift+Space：默认处理器里 Electron/WebView 会先吃掉
window.addEventListener(
  "keydown",
  (e) => {
    if (!recordingHotkey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") return stopRecording();
    const hk = hotkeyFromEvent(e);
    if (!hk) return; // 只按了修饰键，继续等主键
    recordedHotkey = hk;
    recordingHotkey = false;
    $("hotkey-input").value = hk;
    $("hotkey-input").classList.remove("recording");
    $("hotkey-record").textContent = "录制";
    setHotkeyHint("点保存生效", "muted");
  },
  true,
);

// 录制时上面的捕获监听已 stopPropagation，全局 Esc 隐藏窗口不会跟着触发
$("hotkey-save").onclick = async () => {
  if (recordingHotkey) return setHotkeyHint("先按下组合键再保存", "muted");
  const hotkey = recordedHotkey || $("hotkey-input").value.trim();
  if (!hotkey) return setHotkeyHint("请先录制一组组合键", "muted");
  if (hotkey === config.hotkey) return setHotkeyHint("与当前热键相同", "muted");
  const btn = $("hotkey-save");
  btn.disabled = true;
  try {
    const saved = await invoke("set_hotkey", { hotkey });
    config.hotkey = saved || hotkey;
    // 不同步 config 的话下一次 set_config 会把旧热键写回去覆盖
    scheduleSaveConfig();
    recordedHotkey = "";
    $("hotkey-input").value = config.hotkey;
    $("about-hotkey").textContent = config.hotkey;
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
  qEl.focus();
}

function showAsk() {
  leaveSettings();
}

async function loadConfig() {
  try {
    config = await invoke("get_config");
  } catch (e) {
    statusEl.textContent = "读取配置失败";
    return;
  }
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

$("copy").onclick = () => {
  copyText(lastAnswer);
  statusEl.textContent = "已复制";
  setTimeout(() => setBusy(false), 1200);
};

$("followup").onclick = () => {
  if (!lastAnswer) return;
  answerEl.hidden = true;
  answerEl.textContent = "";
  actionsEl.hidden = true;
  qEl.focus();
};

$("new").onclick = () => {
  // 当前会话还是空的就只清视图，避免脏下一串空白会话
  if (curSession()?.messages.length) return createSession();
  resetView();
  qEl.value = "";
  qEl.focus();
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
  if (e.key === "Escape") {
    e.preventDefault();
    if (!$("sess-panel").hidden) return openPanel(false);
    invoke("hide_window");
  }
});

listen("prefill", (event) => {
  const text = event.payload;
  if (typeof text === "string" && text.trim()) {
    resetView();
    qEl.value = text.trim();
    qEl.style.height = "auto";
    qEl.style.height = Math.min(qEl.scrollHeight, 150) + "px";
  }
  showAsk();
  qEl.focus();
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
