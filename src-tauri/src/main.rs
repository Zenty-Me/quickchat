#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod protocol;

use std::path::PathBuf;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use protocol::{Delta, Protocol};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

const DEFAULT_BASE_URL: &str = "https://api.openai.com/v1";
const DEFAULT_MODEL: &str = "gpt-4o-mini";
const DEFAULT_HOTKEY: &str = "Ctrl+Shift+Space";
// 窗口内快捷键只存盘，前端自己匹配 keydown，不走全局注册
const DEFAULT_NEW_HOTKEY: &str = "Ctrl+N";
const DEFAULT_PIN_HOTKEY: &str = "Ctrl+Shift+P";
const KEYRING_SERVICE: &str = "quickchat";
const LEGACY_KEYRING_USER: &str = "api-key";
const SYSTEM_PROMPT: &str = "用简体中文回答，简洁直接，必要时用 Markdown。";

#[derive(Serialize, Deserialize, Clone)]
struct Provider {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    protocol: Protocol,
    #[serde(default = "default_base_url")]
    base_url: String,
    #[serde(default = "default_model")]
    model: String,
    /// 思考开关：空 = 不发参数（跟随服务商默认），"off" = 关，其余按协议当前后端支持的档位下发
    #[serde(default)]
    thinking: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct Config {
    #[serde(default = "default_hotkey")]
    hotkey: String,
    #[serde(default)]
    active: String,
    #[serde(default)]
    providers: Vec<Provider>,
    /// 钉住：失焦时不自动隐藏（设置页同样受益）
    #[serde(default)]
    pinned: bool,
    #[serde(default = "default_new_hotkey")]
    new_hotkey: String,
    #[serde(default = "default_pin_hotkey")]
    pin_hotkey: String,
}

impl Default for Config {
    fn default() -> Self {
        let p = Provider::default();
        Config {
            hotkey: default_hotkey(),
            active: p.id.clone(),
            providers: vec![p],
            pinned: false,
            new_hotkey: default_new_hotkey(),
            pin_hotkey: default_pin_hotkey(),
        }
    }
}

impl Default for Provider {
    fn default() -> Self {
        Provider {
            id: new_id(),
            name: "OpenAI".into(),
            protocol: Protocol::OpenAi,
            base_url: default_base_url(),
            model: default_model(),
            thinking: "".into(),
        }
    }
}

fn new_id() -> String {
    format!(
        "p{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    )
}

fn default_base_url() -> String {
    DEFAULT_BASE_URL.to_string()
}

fn default_model() -> String {
    DEFAULT_MODEL.to_string()
}

fn default_hotkey() -> String {
    DEFAULT_HOTKEY.to_string()
}

fn default_new_hotkey() -> String {
    DEFAULT_NEW_HOTKEY.to_string()
}

fn default_pin_hotkey() -> String {
    DEFAULT_PIN_HOTKEY.to_string()
}

#[derive(Serialize, Deserialize, Clone)]
struct Turn {
    role: String,
    content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    images: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
struct Session {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    updated_at: i64,
    #[serde(default)]
    messages: Vec<Turn>,
}

#[derive(Serialize, Deserialize, Clone)]
struct SessionFile {
    #[serde(default)]
    active: String,
    #[serde(default)]
    sessions: Vec<Session>,
}

impl Default for SessionFile {
    fn default() -> Self {
        SessionFile {
            active: String::new(),
            sessions: Vec::new(),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "t", content = "v")]
enum StreamEvent {
    Delta(String),
    Done,
    Error(String),
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("config.json"))
}

fn write_config(app: &AppHandle, config: &Config) -> Result<(), String> {
    let path = config_path(app)?;
    let raw = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    std::fs::write(path, raw).map_err(|e| e.to_string())
}

fn sessions_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("sessions.json"))
}

#[derive(Serialize, Deserialize, Clone, Copy, Default)]
struct WindowState {
    #[serde(default)]
    x: i32,
    #[serde(default)]
    y: i32,
    #[serde(default)]
    w: u32,
    #[serde(default)]
    h: u32,
}

type WindowStateStore = Arc<Mutex<Option<WindowState>>>;

/// 焦点策略：钉住或停在设置页时不因失焦隐藏
#[derive(Default)]
struct UiState {
    pinned: AtomicBool,
    settings: AtomicBool,
}

/// 中断当前流式回答的软停止标志
static STOP_ASK: AtomicBool = AtomicBool::new(false);

fn window_state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("window.json"))
}

fn load_window_state(app: &AppHandle) -> Option<WindowState> {
    let raw = std::fs::read_to_string(window_state_path(app).ok()?).ok()?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).ok()
}

fn save_window_state(app: &AppHandle, state: &WindowState) -> Result<(), String> {
    let path = window_state_path(app)?;
    let raw = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// 只在隐藏/退出时落盘，避免拖动时每个 Moved 事件都写文件
fn flush_window_state(app: &AppHandle) {
    let Some(store) = app.try_state::<WindowStateStore>() else {
        return;
    };
    let saved = store.lock().ok().and_then(|g| *g);
    if let Some(state) = saved {
        let _ = save_window_state(app, &state);
    }
}

/// 保存的矩形与任一显示器有交集才返回坐标，否则返回 None（交给默认居中）
fn clamp_to_monitors(
    pos: (i32, i32),
    size: (u32, u32),
    monitors: &[(i32, i32, u32, u32)],
) -> Option<(i32, i32)> {
    let (x, y) = (pos.0 as i64, pos.1 as i64);
    let (w, h) = (size.0 as i64, size.1 as i64);
    monitors
        .iter()
        .any(|&(mx, my, mw, mh)| {
            let (mx, my, mw, mh) = (mx as i64, my as i64, mw as i64, mh as i64);
            x < mx + mw && x + w > mx && y < my + mh && y + h > my
        })
        .then_some(pos)
}

fn parse_hotkey_arg(s: &str) -> Result<String, String> {
    let trimmed = s.trim();
    Shortcut::from_str(trimmed).map_err(|e| format!("快捷键格式不正确：{e}"))?;
    Ok(trimmed.to_string())
}

/// 配置里的热键坏掉时的兼底，注册回滚也用它，保证不会一个热键都不剩
fn shortcut_or_default(hotkey: &str) -> Shortcut {
    Shortcut::from_str(hotkey)
        .unwrap_or_else(|_| Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space))
}

fn write_sessions(app: &AppHandle, file: &SessionFile) -> Result<(), String> {
    let path = sessions_path(app)?;
    let raw = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    // 先写同目录临时文件再 rename：中途被杀不会留下半截 JSON
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// 旧版单服务商配置转换为档案列表；第二个返回值表示是否需要回写迁移结果
fn parse_config(raw: &str) -> (Config, bool) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else {
        return (Config::default(), true);
    };
    if v.get("providers").and_then(|p| p.as_array()).is_some() {
        let cfg = serde_json::from_value::<Config>(v).unwrap_or_default();
        return (normalize(cfg), false);
    }
    let base_url = v["base_url"]
        .as_str()
        .unwrap_or(DEFAULT_BASE_URL)
        .trim_end_matches('/')
        .to_string();
    let name = if base_url.contains("api.openai.com") {
        "OpenAI"
    } else {
        "默认服务商"
    };
    let p = Provider {
        id: new_id(),
        name: name.into(),
        protocol: Protocol::OpenAi,
        base_url,
        model: v["model"].as_str().unwrap_or(DEFAULT_MODEL).to_string(),
        thinking: String::new(),
    };
    let cfg = Config {
        hotkey: v["hotkey"].as_str().unwrap_or(DEFAULT_HOTKEY).to_string(),
        active: p.id.clone(),
        providers: vec![p],
        pinned: false,
        new_hotkey: default_new_hotkey(),
        pin_hotkey: default_pin_hotkey(),
    };
    (cfg, true)
}

fn normalize_sessions(mut file: SessionFile) -> SessionFile {
    file.sessions.retain(|s| !s.id.is_empty());
    if file.sessions.is_empty() {
        file.active.clear();
    } else if !file.sessions.iter().any(|s| s.id == file.active) {
        file.active = file.sessions[0].id.clone();
    }
    file
}

fn normalize(mut cfg: Config) -> Config {
    cfg.providers.retain(|p| !p.id.is_empty());
    if cfg.providers.is_empty() {
        return Config::default();
    }
    if !cfg.providers.iter().any(|p| p.id == cfg.active) {
        cfg.active = cfg.providers[0].id.clone();
    }
    if cfg.new_hotkey.trim().is_empty() {
        cfg.new_hotkey = default_new_hotkey();
    }
    if cfg.pin_hotkey.trim().is_empty() {
        cfg.pin_hotkey = default_pin_hotkey();
    }
    cfg
}

fn migrate_legacy_key(cfg: &Config) {
    let Some(old) = keyring::Entry::new(KEYRING_SERVICE, LEGACY_KEYRING_USER)
        .ok()
        .and_then(|e| e.get_password().ok())
    else {
        return;
    };
    let Some(first) = cfg.providers.first() else {
        return;
    };
    let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, &first.id) else {
        return;
    };
    if entry.set_password(&old).is_ok() {
        if let Ok(legacy) = keyring::Entry::new(KEYRING_SERVICE, LEGACY_KEYRING_USER) {
            let _ = legacy.delete_credential();
        }
    }
}

fn load_config(app: &AppHandle) -> Result<Config, String> {
    let path = config_path(app)?;
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Ok(Config::default());
    };
    let (cfg, migrated) = parse_config(raw.trim_start_matches('\u{feff}'));
    if migrated {
        if !raw.trim().is_empty() {
            let _ = std::fs::write(path.with_extension("json.bak"), &raw);
        }
        write_config(app, &cfg)?;
        migrate_legacy_key(&cfg);
    }
    Ok(cfg)
}

fn entry_for(provider_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, provider_id).map_err(|e| e.to_string())
}

fn read_key(provider_id: &str) -> Option<String> {
    entry_for(provider_id)
        .ok()
        .and_then(|e| e.get_password().ok())
        .or_else(|| std::env::var("QUICKCHAT_API_KEY").ok())
        .filter(|k| !k.trim().is_empty())
}

#[tauri::command]
fn get_config(app: AppHandle) -> Result<Config, String> {
    load_config(&app)
}

#[tauri::command]
fn set_config(app: AppHandle, config: Config) -> Result<(), String> {
    let config = normalize(config);
    let old = load_config(&app)?;
    for gone in old
        .providers
        .iter()
        .filter(|p| !config.providers.iter().any(|q| q.id == p.id))
    {
        if let Ok(entry) = entry_for(&gone.id) {
            let _ = entry.delete_credential();
        }
    }
    write_config(&app, &config)
}

/// 解析会话文件（容 BOM）；None 表示内容损坏
fn parse_sessions(raw: &str) -> Option<SessionFile> {
    serde_json::from_str::<SessionFile>(raw.trim_start_matches('\u{feff}')).ok()
}

/// 读取会话列表；文件缺失时用空列表，损坏时先另存为 sessions.json.bad 再返回空列表
#[tauri::command]
fn get_sessions(app: AppHandle) -> Result<SessionFile, String> {
    let path = sessions_path(&app)?;
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Ok(SessionFile::default());
    };
    let Some(file) = parse_sessions(&raw) else {
        // 留着用户可能还能救的历史，别让前端下一次保存盖掉；rename 失败也照样返回默认值
        let _ = std::fs::rename(&path, path.with_extension("json.bad"));
        return Ok(SessionFile::default());
    };
    Ok(normalize_sessions(file))
}

/// 保存会话列表，写入前规范化 active 与空会话
#[tauri::command]
fn save_sessions(app: AppHandle, file: SessionFile) -> Result<(), String> {
    write_sessions(&app, &normalize_sessions(file))
}

#[tauri::command]
fn key_status(provider_id: String) -> bool {
    read_key(&provider_id).is_some()
}

#[tauri::command]
fn set_key(provider_id: String, key: String) -> Result<(), String> {
    let entry = entry_for(&provider_id)?;
    if key.trim().is_empty() {
        let _ = entry.delete_credential();
        return Ok(());
    }
    entry.set_password(key.trim()).map_err(|e| e.to_string())
}

#[tauri::command]
fn hide_window(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    flush_window_state(&app);
}

#[tauri::command]
fn set_hotkey(app: AppHandle, hotkey: String) -> Result<String, String> {
    let next = parse_hotkey_arg(&hotkey)?;
    let mut cfg = load_config(&app)?;
    if cfg.hotkey == next {
        return Ok(next);
    }
    let old = cfg.hotkey.clone();
    // next 已经过 parse_hotkey_arg 校验，这里不会落到兼底分支
    let parsed = shortcut_or_default(&next);
    app.global_shortcut()
        .unregister_all()
        .map_err(|e| e.to_string())?;
    if let Err(e) = app.global_shortcut().register(parsed) {
        // 注册失败要把旧热键恢复回去，否则用户会失去唤起入口
        let _ = app.global_shortcut().register(shortcut_or_default(&old));
        return Err(format!("该快捷键已被其它程序占用：{e}"));
    }
    cfg.hotkey = next.clone();
    write_config(&app, &cfg)?;
    Ok(next)
}

#[tauri::command]
fn get_autostart(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let launcher = app.autolaunch();
    if enabled {
        launcher.enable().map_err(|e| e.to_string())
    } else {
        launcher.disable().map_err(|e| e.to_string())
    }
}

#[tauri::command]
fn reset_window(app: AppHandle) -> Result<(), String> {
    if let Ok(path) = window_state_path(&app) {
        let _ = std::fs::remove_file(path);
    }
    // 内存里的旧坐标也要清掉，否则退出时会又被写回 window.json
    if let Some(store) = app.try_state::<WindowStateStore>() {
        if let Ok(mut g) = store.lock() {
            *g = None;
        }
    }
    let Some(win) = app.get_webview_window("main") else {
        return Ok(());
    };
    win.set_size(LogicalSize::new(760.0, 440.0))
        .map_err(|e| e.to_string())?;
    win.center().map_err(|e| e.to_string())
}

#[tauri::command]
fn config_dir(app: AppHandle) -> Result<String, String> {
    app.path()
        .app_config_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn ask(
    app: AppHandle,
    prompt: String,
    images: Vec<String>,
    history: Vec<Turn>,
    channel: Channel<StreamEvent>,
) -> Result<(), String> {
    // 每次提问重置停止标志：上一轮的 stop 不该带走这一轮
    STOP_ASK.store(false, Ordering::SeqCst);
    let cfg = load_config(&app)?;
    let Some(p) = cfg
        .providers
        .iter()
        .find(|p| p.id == cfg.active)
        .or_else(|| cfg.providers.first())
    else {
        let _ = channel.send(StreamEvent::Error("尚未配置服务商，请先在设置里添加".into()));
        return Ok(());
    };
    let key = match read_key(&p.id) {
        Some(k) => k,
        None => {
            let _ = channel.send(StreamEvent::Error(
                "尚未设置 API Key，请先在设置里填写".into(),
            ));
            return Ok(());
        }
    };

    let mut messages = vec![serde_json::json!({ "role": "system", "content": SYSTEM_PROMPT })];
    for t in &history {
        let mut m = serde_json::json!({ "role": t.role, "content": t.content });
        if !t.images.is_empty() {
            m["images"] = serde_json::json!(t.images);
        }
        messages.push(m);
    }
    let mut cur = serde_json::json!({ "role": "user", "content": prompt });
    if !images.is_empty() {
        cur["images"] = serde_json::json!(images);
    }
    messages.push(cur);

    let url = protocol::endpoint(p.protocol, &p.base_url, &p.model);
    // 自动档每轮现算：难题才给额外思考时间，小问题不陪着想几十秒
    let thinking = if p.thinking == "auto" {
        let ctx: usize = history.iter().map(|t| t.content.chars().count()).sum();
        protocol::auto_effort(p.protocol, &prompt, ctx)
    } else {
        p.thinking.clone()
    };
    let body = protocol::build_body(p.protocol, &p.model, &messages, true, &thinking);

    let resp = match protocol::auth(p.protocol, http().post(&url), &key)
        .json(&body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let _ = channel.send(StreamEvent::Error(format!("请求失败: {e}")));
            return Ok(());
        }
    };

    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let _ = channel.send(StreamEvent::Error(format!("HTTP {code}: {}", snippet(&text))));
        return Ok(());
    }

    let mut stream = resp.bytes_stream();
    // 按字节缓存、只把完整的行交给解析器：逐 chunk 做 lossy 拼接会把跨包的多字节字切坏
    let mut buf: Vec<u8> = Vec::new();
    let mut pending = String::new();
    while let Some(chunk) = stream.next().await {
        // 用户点了停止：只关本地流，Done 也不发，前端自己收尾
        if STOP_ASK.load(Ordering::SeqCst) {
            return Ok(());
        }
        let Ok(chunk) = chunk else { break };
        buf.extend_from_slice(&chunk);
        let mut start = 0;
        while let Some(rel) = buf[start..].iter().position(|b| *b == b'\n') {
            let end = start + rel + 1;
            let line = String::from_utf8_lossy(&buf[start..end]).into_owned();
            start = end;
            match protocol::parse_line(p.protocol, &line) {
                Delta::Text(t) => pending.push_str(&t),
                Delta::Done => {
                    flush_delta(&channel, &mut pending);
                    let _ = channel.send(StreamEvent::Done);
                    return Ok(());
                }
                Delta::Fail(msg) => {
                    flush_delta(&channel, &mut pending);
                    let _ = channel.send(StreamEvent::Error(msg));
                    return Ok(());
                }
                Delta::Skip => {}
            }
        }
        buf.drain(..start);
        // 一个 chunk 常带多行增量：合并成一次 IPC，别一个 token 一条消息
        flush_delta(&channel, &mut pending);
    }
    flush_delta(&channel, &mut pending);
    let _ = channel.send(StreamEvent::Done);
    Ok(())
}

fn flush_delta(channel: &Channel<StreamEvent>, pending: &mut String) {
    if pending.is_empty() {
        return;
    }
    let _ = channel.send(StreamEvent::Delta(std::mem::take(pending)));
}

/// 复用同一个连接池：每次新建 Client 等于重新做一遍 TCP + TLS 握手（实测多 0.3–0.8 s）
fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(reqwest::Client::new)
}

fn snippet(text: &str) -> String {
    text.chars().take(300).collect()
}

#[tauri::command]
fn stop_ask() {
    STOP_ASK.store(true, Ordering::SeqCst);
}

/// 钉住开关：同时决定失焦是否隐藏
#[tauri::command]
fn set_pinned(app: AppHandle, pinned: bool) -> Result<(), String> {
    if let Some(ui) = app.try_state::<UiState>() {
        ui.pinned.store(pinned, Ordering::SeqCst);
    }
    let mut cfg = load_config(&app)?;
    if cfg.pinned != pinned {
        cfg.pinned = pinned;
        write_config(&app, &cfg)?;
    }
    Ok(())
}

/// 前端切换问答/设置视图时调用，决定失焦能不能隐藏
#[tauri::command]
fn set_view(app: AppHandle, settings: bool) {
    if let Some(ui) = app.try_state::<UiState>() {
        ui.settings.store(settings, Ordering::SeqCst);
    }
}

const UPDATE_LATEST: &str = "https://api.github.com/repos/Zenty-Me/quickchat/releases/latest";
const UPDATE_TMP: &str = "quickchat.update.exe";
const UPDATE_OLD: &str = "quickchat.old.exe";

#[derive(Clone, Serialize, Deserialize)]
pub struct UpdateInfo {
    pub version: String,
    pub url: String,
    pub digest: String,
    pub size: u64,
    pub notes: String,
}

/// 从 GitHub release JSON 取更新信息；只认 .exe asset，优先第一个
fn parse_release(raw: &str) -> Result<UpdateInfo, String> {
    let v: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| "更新服务返回的不是 JSON".to_string())?;
    let version = v["tag_name"]
        .as_str()
        .ok_or("更新信息缺少版本号")?
        .trim_start_matches('v')
        .to_string();
    let notes: String = v["body"]
        .as_str()
        .unwrap_or_default()
        .chars()
        .take(4000)
        .collect();
    let asset = v["assets"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|a| {
            a["name"]
                .as_str()
                .map(|n| n.to_ascii_lowercase().ends_with(".exe"))
                .unwrap_or(false)
        })
        .ok_or("该版本没有可下载的 exe")?;
    let url = asset["browser_download_url"]
        .as_str()
        .ok_or("更新信息缺少下载地址")?;
    Ok(UpdateInfo {
        version,
        url: url.to_string(),
        digest: asset["digest"].as_str().unwrap_or_default().to_string(),
        size: asset["size"].as_u64().unwrap_or(0),
        notes,
    })
}

/// 远端版本是否更新；任一侧不是合法 semver 都按「不是新版」处理
fn is_newer(latest: &str, current: &str) -> bool {
    match (
        semver::Version::parse(latest),
        semver::Version::parse(current),
    ) {
        (Ok(l), Ok(c)) => l > c,
        _ => false,
    }
}

// GitHub 匿名 API 每小时 60 次，403 基本都是同一出口 IP 的配额被用完，
// 说成「检查更新失败」会让人以为程序坏了
fn update_err(status: u16) -> String {
    match status {
        403 | 429 => "GitHub 限流：暂时查不到新版，过一会儿再试".to_string(),
        404 => "GitHub 上找不到最新版本（release 可能未发布）".to_string(),
        500..=599 => format!("GitHub 服务器出错 · HTTP {status}，过一会儿再试"),
        _ => format!("检查更新失败 · HTTP {status}"),
    }
}

fn hex_of(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// 流式下载用的是增量 hasher，整串摘要只在测试里用
#[cfg(test)]
fn sha256_hex(bytes: &[u8]) -> String {
    hex_of(Sha256::digest(bytes).as_slice())
}

/// digest 形如 "sha256:<hex>"；空字符串表示发布方没提供，跳过校验
fn digest_ok(digest: &str, hex: &str) -> bool {
    match digest.strip_prefix("sha256:") {
        Some(expected) => expected.eq_ignore_ascii_case(hex),
        None => digest.is_empty(),
    }
}

async fn fetch_latest(current: &str) -> Result<Option<UpdateInfo>, String> {
    let resp = http()
        .get(UPDATE_LATEST)
        .header("User-Agent", format!("quickchat/{current}"))
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| "无法连接 GitHub 检查更新".to_string())?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(update_err(status));
    }
    let text = resp.text().await.unwrap_or_default();
    let info = parse_release(&text)?;
    Ok(if is_newer(&info.version, current) {
        Some(info)
    } else {
        None
    })
}

/// 边下边算 SHA-256；失败不留半截文件
async fn download_verified(info: &UpdateInfo, dest: &std::path::Path) -> Result<(), String> {
    let result = download_to(info, dest).await;
    if result.is_err() {
        let _ = std::fs::remove_file(dest);
    }
    result
}

/// 下载迟于这个速度就视为卡死；按 4 KB/s 估，小包最少给 2 分钟。
fn download_timeout(size: u64) -> Duration {
    Duration::from_secs(120).max(Duration::from_secs(size / 4096))
}

async fn download_to(info: &UpdateInfo, dest: &std::path::Path) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(download_timeout(info.size))
        .build()
        .map_err(|_| "下载失败 · 无法初始化网络".to_string())?;
    let resp = client
        .get(&info.url)
        .header("User-Agent", "quickchat")
        .send()
        .await
        .map_err(|_| "下载失败 · 无法连接下载地址".to_string())?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("下载失败 · HTTP {status}"));
    }
    let mut file = std::fs::File::create(dest).map_err(|_| {
        format!("无法写入 {} · 可能没有该目录的写入权限", dest.display())
    })?;
    let mut hasher = Sha256::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "下载中断".to_string())?;
        hasher.update(&chunk);
        std::io::Write::write_all(&mut file, &chunk).map_err(|_| {
            format!("写入 {} 失败 · 磁盘空间不足或没有写入权限", dest.display())
        })?;
    }
    if !digest_ok(&info.digest, &hex_of(hasher.finalize().as_slice())) {
        return Err("下载的文件校验失败".to_string());
    }
    Ok(())
}

/// 换掉 exe 并重启。Windows 上运行中的 exe 不能删除/覆盖，但可以改名。
fn swap_and_restart(app: &AppHandle) -> Result<(), String> {
    let current = std::env::current_exe().map_err(|e| format!("无法定位当前程序: {e}"))?;
    let dir = current
        .parent()
        .ok_or("无法定位当前程序所在目录")?
        .to_path_buf();
    let tmp = dir.join(UPDATE_TMP);
    let old = dir.join(UPDATE_OLD);

    let hint = "可能没有该目录的写入权限（放在 Program Files 下请改用用户目录或管理员运行）";
    let _ = std::fs::remove_file(&old);
    std::fs::rename(&current, &old).map_err(|e| format!("无法重命名当前程序 · {hint}: {e}"))?;
    if let Err(e) = std::fs::rename(&tmp, &current) {
        let _ = std::fs::rename(&old, &current);
        return Err(format!("无法替换为新版本 · {hint}: {e}"));
    }
    if let Err(e) = std::process::Command::new(&current).spawn() {
        let _ = std::fs::rename(&current, &tmp);
        let _ = std::fs::rename(&old, &current);
        return Err(format!("新版本启动失败: {e}"));
    }
    app.exit(0);
    Ok(())
}

/// 启动时清掉上次自更新留下的旧 exe
fn clean_stale_exe() {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let _ = std::fs::remove_file(dir.join(UPDATE_OLD));
        }
    }
}

#[tauri::command]
async fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
async fn check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    fetch_latest(&app.package_info().version.to_string()).await
}

#[tauri::command]
async fn install_update(app: AppHandle, info: UpdateInfo) -> Result<(), String> {
    let current = std::env::current_exe().map_err(|e| format!("无法定位当前程序: {e}"))?;
    let dir = current
        .parent()
        .ok_or("无法定位当前程序所在目录")?
        .to_path_buf();
    download_verified(&info, &dir.join(UPDATE_TMP)).await?;
    swap_and_restart(&app)
}

// shortcut: 只取第一页，模型数超过一页上限（Gemini 默认 50）时列表不全，需要时再加分页
async fn fetch_models(p: &Provider, key: &str) -> Result<Vec<String>, String> {
    let url = protocol::models_endpoint(p.protocol, &p.base_url);
    let resp = protocol::auth(p.protocol, http().get(&url), key)
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| format!("无法连接接口地址 · {url}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err(format!("HTTP {status}: {}", snippet(&text)));
    }
    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|_| format!("返回的不是 JSON: {}", snippet(&text)))?;
    let list = protocol::parse_models(p.protocol, &v);
    if list.is_empty() {
        return Err("接口未返回模型列表".into());
    }
    Ok(list)
}

enum ProbeError {
    Net(String),
    Http(u16, String),
}

async fn probe_chat(p: &Provider, key: &str) -> Result<(), ProbeError> {
    let msgs = vec![serde_json::json!({ "role": "user", "content": "ping" })];
    let mut body = protocol::build_body(p.protocol, &p.model, &msgs, false, "");
    // 测试连接只验证连通性与鉴权：不发思考参数，否则自动档会带上非法的 auto 值
    match p.protocol {
        Protocol::Gemini => body["generationConfig"]["maxOutputTokens"] = serde_json::json!(1),
        _ => body["max_tokens"] = serde_json::json!(1),
    }
    let url = protocol::endpoint(p.protocol, &p.base_url, &p.model);
    let resp = protocol::auth(p.protocol, http().post(&url), key)
        .timeout(Duration::from_secs(12))
        .json(&body)
        .send()
        .await
        .map_err(|e| ProbeError::Net(e.to_string()))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(ProbeError::Http(status, text))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TestResult {
    ok: bool,
    latency_ms: u64,
    model_count: Option<usize>,
    message: String,
}

fn pick_key(provider: &Provider, key: Option<String>) -> Option<String> {
    key.map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .or_else(|| read_key(&provider.id))
}

#[tauri::command]
async fn list_models(provider: Provider, key: Option<String>) -> Result<Vec<String>, String> {
    let key = pick_key(&provider, key).ok_or("未设置 API Key")?;
    fetch_models(&provider, &key).await
}

#[tauri::command]
async fn test_connection(provider: Provider, key: Option<String>) -> Result<TestResult, String> {
    let Some(key) = pick_key(&provider, key) else {
        return Ok(TestResult {
            ok: false,
            latency_ms: 0,
            model_count: None,
            message: "未设置 API Key".into(),
        });
    };
    let started = std::time::Instant::now();
    let latency = |t: std::time::Instant| t.elapsed().as_millis() as u64;

    match fetch_models(&provider, &key).await {
        Ok(list) => {
            return Ok(TestResult {
                ok: true,
                latency_ms: latency(started),
                model_count: Some(list.len()),
                message: format!("认证通过 · {} 个模型", list.len()),
            })
        }
        // 连不上就不必再试一次对话，省掉一轮等待
        Err(e) if e.starts_with("无法连接接口地址") => {
            return Ok(TestResult {
                ok: false,
                latency_ms: latency(started),
                model_count: None,
                message: e,
            })
        }
        Err(_) => {}
    }

    let (ok, message) = match probe_chat(&provider, &key).await {
        Ok(()) => (true, "认证通过 · 模型可用".to_string()),
        Err(ProbeError::Net(e)) => (false, format!("无法连接接口地址 · {e}")),
        Err(ProbeError::Http(code, body)) => (
            false,
            match code {
                401 | 403 => format!("Key 无效 · HTTP {code}"),
                404 => format!("接口地址不对 · HTTP {code}"),
                400 if body.to_lowercase().contains("model") => {
                    format!("模型名不存在 · HTTP {code}")
                }
                _ => format!("HTTP {code}: {}", snippet(&body)),
            },
        ),
    };
    Ok(TestResult {
        ok,
        latency_ms: latency(started),
        model_count: None,
        message,
    })
}

#[cfg(windows)]
fn foreground_is_ours() -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> *mut std::ffi::c_void;
        fn GetWindowThreadProcessId(hwnd: *mut std::ffi::c_void, pid: *mut u32) -> u32;
    }
    unsafe {
        let h = GetForegroundWindow();
        if h.is_null() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, &mut pid);
        pid == std::process::id()
    }
}

#[cfg(not(windows))]
fn foreground_is_ours() -> bool {
    false
}

fn toggle_main(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let visible = win.is_visible().unwrap_or(false);
    if visible {
        let _ = win.hide();
        return;
    }

    let _ = win.show();
    let _ = win.set_focus();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_main(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_config,
            set_config,
            key_status,
            set_key,
            hide_window,
            ask,
            list_models,
            test_connection,
            get_sessions,
            save_sessions,
            app_version,
            check_update,
            install_update,
            set_hotkey,
            get_autostart,
            set_autostart,
            reset_window,
            config_dir,
            set_pinned,
            set_view,
            stop_ask
        ])
        .setup(|app| {
            let handle = app.handle().clone();

            let hotkey = load_config(&handle)
                .map(|c| c.hotkey)
                .unwrap_or_else(|_| default_hotkey());
            let shortcut = shortcut_or_default(&hotkey);
            let _ = app.global_shortcut().register(shortcut);

            let first_run = config_path(&handle).map(|p| !p.exists()).unwrap_or(false);

            let store: WindowStateStore = Arc::new(Mutex::new(None));
            app.manage(store.clone());

            // 钉住状态要跟着配置恢复，否则重启后设置页一失焦就消失
            let pinned = load_config(&handle).map(|c| c.pinned).unwrap_or(false);
            app.manage(UiState {
                pinned: AtomicBool::new(pinned),
                settings: AtomicBool::new(false),
            });

            if let Some(win) = app.get_webview_window("main") {
                let saved = load_window_state(&handle);
                // 显示器拔掉后旧坐标可能落在屏幕外，落不进任何显示器就保留默认居中
                let areas: Vec<(i32, i32, u32, u32)> = win
                    .available_monitors()
                    .unwrap_or_default()
                    .iter()
                    .map(|m| {
                        let p = m.position();
                        let s = m.size();
                        (p.x, p.y, s.width, s.height)
                    })
                    .collect();
                if let Some(state) = saved {
                    if state.w > 0 && state.h > 0 {
                        let _ = win.set_size(PhysicalSize::new(state.w, state.h));
                    }
                    if let Some((x, y)) =
                        clamp_to_monitors((state.x, state.y), (state.w, state.h), &areas)
                    {
                        let _ = win.set_position(PhysicalPosition::new(x, y));
                    }
                }

                let w = win.clone();
                let store = store.clone();
                win.on_window_event(move |event| match event {
                    WindowEvent::Focused(false) => {
                        let w = w.clone();
                        std::thread::spawn(move || {
                            // 原生 select 弹层会抢焦点，立刻隐藏会让下拉一打开窗口就消失
                            std::thread::sleep(std::time::Duration::from_millis(250));
                            // 钉住或停在设置页时不因失焦消失（改配置必然要切窗口切回来）
                            if let Some(ui) = w.app_handle().try_state::<UiState>() {
                                let stay = ui.pinned.load(Ordering::SeqCst)
                                    || ui.settings.load(Ordering::SeqCst);
                                if stay {
                                    return;
                                }
                            }
                            if !w.is_focused().unwrap_or(false) && !foreground_is_ours() {
                                let _ = w.hide();
                                flush_window_state(w.app_handle());
                            }
                        });
                    }
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                        if let (Ok(p), Ok(s)) = (w.outer_position(), w.outer_size()) {
                            if let Ok(mut g) = store.lock() {
                                *g = Some(WindowState {
                                    x: p.x,
                                    y: p.y,
                                    w: s.width,
                                    h: s.height,
                                });
                            }
                        }
                    }
                    _ => {}
                });
                if first_run {
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }

            let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
            let show = MenuItem::with_id(app, "show", "显示", true, None::<&str>)?;
            let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
            let update = MenuItem::with_id(app, "update", "检查更新", true, None::<&str>)?;
            let auto = CheckMenuItem::with_id(app, "auto", "开机自启", true, autostart_on, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &show,
                    &settings,
                    &update,
                    &PredefinedMenuItem::separator(app)?,
                    &auto,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?;

            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => toggle_main(app),
                    "settings" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                            let _ = app.emit("goto-settings", ());
                        }
                    }
                    "auto" => {
                        let launcher = app.autolaunch();
                        let on = launcher.is_enabled().unwrap_or(false);
                        let _ = if on { launcher.disable() } else { launcher.enable() };
                    }
                    "update" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                        let _ = app.emit("update-check", ());
                    }
                    "quit" => {
                        flush_window_state(app);
                        app.exit(0)
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            let tray = tray.build(app)?;

            // 后台静默检查：有新版本只改托盘，不打扰正在提问
            let win = handle.clone();
            std::thread::spawn(move || {
                clean_stale_exe();
                let current = win.package_info().version.to_string();
                let found = tauri::async_runtime::block_on(fetch_latest(&current));
                if let Ok(Some(info)) = found {
                    let _ = update.set_text(format!("有新版本 v{}", info.version));
                    let _ = tray.set_tooltip(Some(format!("quickchat · 有新版本 v{}", info.version)));
                    let _ = win.emit("update-available", &info);
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running quickchat");
}

fn main() {
    run();
}

#[cfg(test)]
mod tests {
    use std::time::Duration;
    use super::{
        clamp_to_monitors, digest_ok, download_timeout, is_newer, normalize_sessions, parse_config,
        parse_hotkey_arg, parse_release, parse_sessions, sha256_hex, update_err, Protocol, Session,
        SessionFile, Turn, WindowState,
    };

    fn session(id: &str) -> Session {
        Session {
            id: id.into(),
            title: String::new(),
            updated_at: 0,
            messages: Vec::new(),
        }
    }

    #[test]
    fn update_errors_say_what_to_do() {
        // 403 是配额问题，不能让人以为程序坏了
        assert!(update_err(403).contains("限流"));
        assert!(update_err(429).contains("限流"));
        assert!(update_err(404).contains("release"));
        assert!(update_err(503).contains("GitHub 服务器出错"));
        assert_eq!(update_err(418), "检查更新失败 · HTTP 418");
    }

    #[test]
    fn in_app_hotkeys_default_and_survive() {
        let providers = r#"[{"id":"p1","name":"x","protocol":"openai","base_url":"https://x/v1","model":"m"}]"#;
        let (cfg, _) = parse_config(&format!(r#"{{"providers":{providers}}}"#));
        assert_eq!(cfg.new_hotkey, "Ctrl+N");
        assert_eq!(cfg.pin_hotkey, "Ctrl+Shift+P");

        let (cfg, _) = parse_config(&format!(
            r#"{{"providers":{providers},"pin_hotkey":"Ctrl+Alt+P","new_hotkey":" "}}"#
        ));
        assert_eq!(cfg.pin_hotkey, "Ctrl+Alt+P");
        assert_eq!(cfg.new_hotkey, "Ctrl+N");
    }

    #[test]
    fn drops_empty_session_id() {
        let file = normalize_sessions(SessionFile {
            active: "a".into(),
            sessions: vec![session(""), session("a")],
        });
        assert_eq!(file.sessions.len(), 1);
        assert_eq!(file.active, "a");
    }

    #[test]
    fn falls_back_active_to_first_session() {
        let file = normalize_sessions(SessionFile {
            active: "gone".into(),
            sessions: vec![session("a"), session("b")],
        });
        assert_eq!(file.active, "a");
    }

    #[test]
    fn clears_active_when_no_sessions() {
        let file = normalize_sessions(SessionFile {
            active: "a".into(),
            sessions: vec![session("")],
        });
        assert!(file.sessions.is_empty());
        assert!(file.active.is_empty());
    }

    #[test]
    fn deserializes_missing_session_fields() {
        let file = serde_json::from_str::<SessionFile>(r#"{"sessions":[{"id":"a"}]}"#).unwrap();
        assert!(file.active.is_empty());
        assert_eq!(file.sessions[0].id, "a");
        assert!(file.sessions[0].title.is_empty());
        assert_eq!(file.sessions[0].updated_at, 0);
        assert!(file.sessions[0].messages.is_empty());
        let empty = serde_json::from_str::<SessionFile>("{}").unwrap();
        assert!(empty.sessions.is_empty());
    }

    #[test]
    fn round_trips_turn_without_defaults() {
        let t: Turn = serde_json::from_str(r#"{"role":"user","content":"hi"}"#).unwrap();
        assert_eq!(t.role, "user");
        assert_eq!(t.content, "hi");
        assert!(t.images.is_empty());
        // 无图片时不写出 images 字段，保持旧会话文件紧凑
        assert!(!serde_json::to_string(&t).unwrap().contains("images"));
    }

    #[test]
    fn migrates_legacy_config() {
        let raw = r#"{"base_url":"https://api.deepseek.com/v1/","model":"deepseek-chat","hotkey":"Ctrl+Alt+Q"}"#;
        let (cfg, migrated) = parse_config(raw);
        assert!(migrated);
        assert_eq!(cfg.hotkey, "Ctrl+Alt+Q");
        assert_eq!(cfg.providers.len(), 1);
        let p = &cfg.providers[0];
        assert_eq!(cfg.active, p.id);
        assert_eq!(p.base_url, "https://api.deepseek.com/v1");
        assert_eq!(p.model, "deepseek-chat");
        assert_eq!(p.protocol, Protocol::OpenAi);
    }

    #[test]
    fn keeps_provider_config_without_migration() {
        let raw = r#"{"hotkey":"Ctrl+Space","active":"p2","providers":[{"id":"p1","name":"A","protocol":"anthropic","base_url":"https://api.anthropic.com/v1","model":"claude"},{"id":"p2","name":"B","protocol":"gemini","base_url":"https://g/v1beta","model":"gemini-2.0-flash"}]}"#;
        let (cfg, migrated) = parse_config(raw);
        assert!(!migrated);
        assert_eq!(cfg.active, "p2");
        assert_eq!(cfg.providers[0].protocol, Protocol::Anthropic);
        assert_eq!(cfg.providers[1].protocol, Protocol::Gemini);
    }

    #[test]
    fn normalizes_dangling_active() {
        let raw = r#"{"hotkey":"Ctrl+Space","active":"gone","providers":[{"id":"p1","name":"A"}]}"#;
        let (cfg, _) = parse_config(raw);
        assert_eq!(cfg.active, "p1");
    }

    #[test]
    fn falls_back_to_default_provider() {
        let (cfg, _) = parse_config(r#"{"hotkey":"Ctrl+Space","active":"","providers":[]}"#);
        assert_eq!(cfg.providers.len(), 1);
        assert_eq!(cfg.active, cfg.providers[0].id);
        assert_eq!(cfg.providers[0].protocol, Protocol::OpenAi);
    }

    #[test]
    fn malformed_sessions_yield_none() {
        assert!(parse_sessions(r#"{"sessions":[{"id":"a"}]}"#).is_some());
        assert!(parse_sessions(r#"{"active":"a","sessions":["#).is_none());
        assert!(parse_sessions(r#"{"sessions":[{"id":"a"}]"#).is_none());
        assert!(parse_sessions("").is_none());
    }

    #[test]
    fn round_trips_bom_prefixed_sessions() {
        let src = SessionFile {
            active: "a".into(),
            sessions: vec![Session {
                id: "a".into(),
                title: "会话".into(),
                updated_at: 1,
                messages: vec![Turn {
                    role: "user".into(),
                    content: "hi".into(),
                    images: Vec::new(),
                }],
            }],
        };
        let raw = format!("\u{feff}{}", serde_json::to_string(&src).unwrap());
        let file = normalize_sessions(parse_sessions(&raw).unwrap());
        assert_eq!(file.active, "a");
        assert_eq!(file.sessions[0].title, "会话");
        assert_eq!(file.sessions[0].messages[0].content, "hi");
    }

    #[test]
    fn get_sessions_normalizes_all_empty_ids() {
        // 与 get_sessions 相同的两步：解析后立即规范化
        let raw = r#"{"active":"x","sessions":[{"id":""}]}"#;
        let file = normalize_sessions(parse_sessions(raw).unwrap());
        assert!(file.sessions.is_empty());
        assert!(file.active.is_empty());
    }

    #[test]
    fn parses_release_json_and_skips_non_exe_assets() {
        let raw = r#"{
            "tag_name": "v0.2.0",
            "body": "修了些东西",
            "assets": [
                {"name": "quickchat_0.2.0_x64-setup.msi", "browser_download_url": "https://x/a.msi", "size": 11},
                {"name": "quickchat_0.2.0_x64.exe", "browser_download_url": "https://x/a.exe", "digest": "sha256:abc", "size": 4400123}
            ]
        }"#;
        let info = parse_release(raw).unwrap();
        assert_eq!(info.version, "0.2.0");
        assert_eq!(info.url, "https://x/a.exe");
        assert_eq!(info.digest, "sha256:abc");
        assert_eq!(info.size, 4400123);
        assert_eq!(info.notes, "修了些东西");
    }

    #[test]
    fn release_json_without_exe_asset_is_error() {
        let raw = r#"{"tag_name":"v0.2.0","assets":[{"name":"a.msi"}]}"#;
        assert!(parse_release(raw).is_err());
        assert!(parse_release("not json").is_err());
        assert!(parse_release(r#"{"assets":[]}"#).is_err());
    }

    #[test]
    fn compares_versions_by_semver() {
        assert!(is_newer("0.2.0", "0.1.0"));
        assert!(!is_newer("0.2.0", "0.2.0"));
        assert!(is_newer("0.10.0", "0.9.0"));
        assert!(!is_newer("0.9.0", "0.10.0"));
        assert!(!is_newer("", "0.1.0"));
        assert!(!is_newer("0.2.0", ""));
    }

    #[test]
    fn download_timeout_scales_with_size() {
        assert_eq!(download_timeout(0), Duration::from_secs(120));
        assert_eq!(download_timeout(4306432), Duration::from_secs(1051));
    }

    #[test]
    fn compares_sha256_digest() {
        assert_eq!(
            sha256_hex(b"quickchat"),
            "ebf05b0c850773a6e1475226439972d741b56835d3adcec42c9c75272b4132fa"
        );
        assert!(digest_ok(
            "sha256:EBF05B0C850773A6E1475226439972D741B56835D3ADCEC42C9C75272B4132FA",
            "ebf05b0c850773a6e1475226439972d741b56835d3adcec42c9c75272b4132fa"
        ));
        assert!(digest_ok(
            "",
            "ebf05b0c850773a6e1475226439972d741b56835d3adcec42c9c75272b4132fa"
        ));
        assert!(!digest_ok(
            "sha256:00",
            "ebf05b0c850773a6e1475226439972d741b56835d3adcec42c9c75272b4132fa"
        ));
    }

    #[test]
    fn round_trips_window_state() {
        let state = WindowState {
            x: -120,
            y: 64,
            w: 760,
            h: 440,
        };
        let raw = serde_json::to_string(&state).unwrap();
        let back: WindowState = serde_json::from_str(&raw).unwrap();
        assert_eq!((back.x, back.y, back.w, back.h), (-120, 64, 760, 440));
    }

    #[test]
    fn window_state_defaults_missing_fields() {
        let back: WindowState = serde_json::from_str("{\"w\":800}").unwrap();
        assert_eq!((back.x, back.y, back.w, back.h), (0, 0, 800, 0));
    }

    #[test]
    fn keeps_position_inside_a_monitor() {
        let monitors = [(0, 0, 1920, 1080)];
        assert_eq!(
            clamp_to_monitors((100, 100), (760, 440), &monitors),
            Some((100, 100))
        );
        // 部分越界但仍与屏幕有交集：保留，交给系统修正
        assert_eq!(
            clamp_to_monitors((-500, 100), (760, 440), &monitors),
            Some((-500, 100))
        );
    }

    #[test]
    fn drops_position_outside_every_monitor() {
        let monitors = [(0, 0, 1920, 1080), (1920, 0, 2560, 1440)];
        assert_eq!(clamp_to_monitors((5000, 5000), (760, 440), &monitors), None);
        assert_eq!(clamp_to_monitors((0, 0), (760, 440), &[]), None);
        // 落在第二块屏幕上也算有效
        assert_eq!(
            clamp_to_monitors((2000, 100), (760, 440), &monitors),
            Some((2000, 100))
        );
    }

    #[test]
    fn accepts_well_formed_hotkeys() {
        assert_eq!(
            parse_hotkey_arg(" Ctrl+Shift+Space ").unwrap(),
            "Ctrl+Shift+Space"
        );
        assert_eq!(parse_hotkey_arg("Ctrl+Alt+Q").unwrap(), "Ctrl+Alt+Q");
        assert_eq!(parse_hotkey_arg("F9").unwrap(), "F9");
    }

    #[test]
    fn rejects_bad_hotkeys() {
        assert!(parse_hotkey_arg("Ctrl+Shift+").is_err());
        assert!(parse_hotkey_arg("Ctrl+Q+Shift").is_err());
        assert!(parse_hotkey_arg("").is_err());
        assert!(parse_hotkey_arg("Ctrl+").is_err());
    }
}