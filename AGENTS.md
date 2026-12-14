# quickchat 项目约定

通用开发规则以全局 `AGENTS.md`（`C:\Users\zhangziheng\.agents\AGENTS.md`）为准，本文件只补充项目事实和项目特有约束。

## 定位

一个「不想打断当前工作」的即时问答小工具：按热键（默认 `Ctrl+Shift+Space`，可在设置里改）弹出悬浮窗，回车即问，答案流式显示，Esc 或点到别处就消失。常驻托盘，不是需要专门打开的聊天应用。

目标按优先级：

1. **唤出与提问零成本** — 热键唤起、Enter 发送。
2. **不干扰正在做的事** — 无边框置顶、失焦自动隐藏、`skipTaskbar`、托盘兜底；用完即消失。
3. **单文件、无依赖负担** — 约 4 MB 单 exe（`bundle.active = false`），不写注册表。

**已具备的能力**：

- **会话管理**：多会话、可切换、可改名删除、跨启动保留。数据在 `%APPDATA%\com.quickchat.app\sessions.json`（`SessionFile { active, sessions }` / `Session { id, title, updated_at, messages }`），Rust 侧只读写落盘，状态在前端（`ui/app.js` 的 `sessionFile`）。`ask` 的上下文由当前会话 `messages` 派生，仍截断为最后 6 条。
- **钉住、视图记忆与窗口内快捷键**：顶栏 📍 或 `pin_hotkey`（默认 `Ctrl+Shift+P`）钉住后失焦不隐藏（`UiState.pinned`，落盘 `config.pinned`）；设置页打开期间同样不自动隐藏（`UiState.settings`，由前端 `set_view` 同步）；热键唤起回到上次所在视图。`new_hotkey`（默认 `Ctrl+N`）新建会话并清空未发送草稿。这两个窗口内快捷键只存 `config`（`#[serde(default)]`），不走全局注册，由前端 `matchesHotkey()` 在 `document` keydown 里匹配；设置页三组快捷键共用一套录制/保存流程（`HOTKEY_FIELDS`）。
- **服务商配置**：`ui/presets.js` 内置 16 家服务商目录（地址、常用模型、品牌色），卡片点选即切换；接口地址自动推断协议；模型留空且有 Key 时可拉取列表。
- **思考开关**：`Provider.thinking`（`#[serde(default)]`）为空=不发任何思考参数（跟随服务商默认，老配置行为不变）；`auto`=每次提问现算档位（`protocol::auto_effort`：问题 + 历史超过 600 字符或含代码块/分析类关键词算难题，OpenAI 系难题 `medium`、小问题 `low`；Anthropic/Gemini 难题不干预、小问题 `off`）；其余值直接下发。`reasoning_effort: "none"` 会被部分模型拒绝（gpt-6.2-sol 报 `does not support reasoning effort "none"`），所以默认档必须是不发。`probe_chat` 固定不发思考参数。顶栏 `#think-sel` 直接改当前服务商的这个字段（与设置页 `#s-thinking` 同源，`paintThinking` 两处共用一份选项表），改完立即 `saveConfigNow`。
- **窗口可缩放、可拖动、记住位置**：`resizable: true`，最小 CSS 520×360。无边框窗口去掉 `shadow` 才能四边四角缩放（tao 在有阴影的无边框窗口上只允许拖上边缘）。顶栏用 `data-tauri-drag-region="deep"` 让整条可拖，弹出面板要标 `="false"` 防误拖；拖动依赖 `core:window:allow-start-dragging` 等权限，缺权限时 Tauri 的拖拽脚本静默失败（`drag.js` 不 catch 那个 invoke）。位置存 `%APPDATA%\com.quickchat.app\window.json`（`WindowState { x, y, w, h }`，物理像素），只在 `hide`/退出时落盘，启动时若与任何显示器无交集就放弃恢复交给 `center`。
- **设置页**：左侧 96px 分类栏（服务商 / 快捷键 / 窗口 / 更新 / 关于）+ 右面板，`showPane()` 切 `.snav-btn.on` 与 `section.pane[hidden]`，底部「保存并测试」只在服务商分类显示。快捷键支持录制 + `set_hotkey` 免重启（`unregister_all` 后重注册，注册失败回滚旧热键，否则用户会失去唤起手段）。窗口页有开机自启（`tauri-plugin-autostart`）与重置尺寸。
- **自更新**：`main.rs` 的 `parse_release`/`is_newer`/`fetch_latest` 拉 GitHub `releases/latest`，比对 `app.package_info().version`；`install_update` 下载到 exe 同目录，边下边算 SHA-256 与 asset 的 `digest` 比对，再改名 `quickchat.old.exe` → 换成新 exe → 启动新进程 → `app.exit(0)`。启动时清 `quickchat.old.exe` 并静默检查，新版只在托盘提示；菜单「检查更新」发 `update-check` 由前端展示。没有用 `tauri-plugin-updater`，因为它要求安装包（`bundle.active = true`），与单 exe 定位冲突。
  - 版本号只在 `src-tauri/Cargo.toml` 写一处；`tauri.conf.json` 不写 `version`，回退到 `CARGO_PKG_VERSION`（`tauri-codegen` 的 `context.rs:259`）。发版时只改 Cargo.toml 的 `version`，再打 tag 传 exe。
  - GitHub asset 必须带 `digest`（gh CLI 上传自动生成），空 digest 时跳过校验。exe 无代码签名，首次运行会被 SmartScreen 拦一次。

**在扩的方向**（功能尚未完整，不是「不做」，实现时不要用现有简化结构把它们挡死）：

- **多模态**：已支持图片粘贴输入（剪贴板 `paste` 最多 4 张，大图自动缩放到 1600px/JPEG 压缩，预览条可移除，支持纯图或图文混发）。`Turn.images: Vec<String>`（`#[serde(default, skip_serializing_if = "Vec::is_empty")]`）存 `data:image/...;base64,...` 兼容旧会话；`ask` 新增 `images: Vec<String>` 参数，`protocol::build_body` 按三协议分别编码（OpenAI `image_url`、Anthropic `source.base64`、Gemini `inlineData`）。文件/拖拽等其余模态待扩。
- **前端能力优化**：前端可能变复杂。现状 `ui/` 是无打包器的静态目录（`app.js` 用原生 ES module，`presets.js` 与其同目录），「无前端打包器」是当前事实而非禁令；若复杂到确需构建链或框架，先和用户确认再引入，不要静默扩容。

明确不做：

- **不做跨平台**：Windows 10/11 是唯一目标（需 WebView2；`keyring` 用了 `windows-native`，`foreground_is_ours` 只有 Windows 实现）。
- **不做工具调用 / Agent 编排**：只做问答，不接 function calling 或自主执行。

## 栈

- Tauri v2 + WebView2，Rust edition 2021（`rust-version = "1.77"`）。
- 前端当前为纯静态 HTML/CSS/JS，`ui/` 直接作为 `frontendDist`。

## 目录

- `ui/index.html` — 问答页 + 设置页两个视图，含 CSP meta。
- `ui/app.js` — 状态机、流式渲染、手写 Markdown 子集（`render()`）、会话管理、服务商卡片与编辑表单。
- `ui/presets.js` — 服务商目录 `PRESETS`、`inferProtocol()`（按地址推断协议）、`presetForProvider()`（按地址回填图标与品牌色）。
- `ui/style.css` — 深色主题。
- `src-tauri/src/main.rs` — 热键、托盘、窗口、配置读写、凭据、Tauri 命令、SSE 流式转发。
- `src-tauri/src/protocol.rs` — 三种协议（OpenAi/Anthropic/Gemini）的端点、请求体、认证头、增量解析、模型列表解析及其单测。
- `src-tauri/tauri.conf.json` — 窗口、CSP、bundle 配置。

## 运行与验证

- 构建：`cd src-tauri && cargo build --release` → `src-tauri\target\release\quickchat.exe`。
- 测试：`cd src-tauri && cargo test`（当前 30 个用例）。改动 `protocol.rs` 或 `parse_config`/`normalize`/`normalize_sessions`/`parse_release`/`is_newer`/`clamp_to_monitors`/`parse_hotkey_arg` 必须跑。
- 前端语法检查：`node --input-type=module --check < ui/app.js`（`presets.js` 同理）。
- 本机未装 `cargo tauri`；改前端无需额外构建步骤，但 UI 只能靠实际运行 exe 验证（无自动化 UI 测试），交付时说明验证到哪一步。可用 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=9222'` 启动 exe，再用 CDP 在真实 WebView 里点击与截图，比 Win32 模拟点击可靠。

## 项目边界

- **API Key 不进前端、不进 `config.json`**：存 Windows 凭据管理器（service `quickchat`，账户名 = provider id）；`QUICKCHAT_API_KEY` 仅作调试兜底。这条不随功能扩展放宽。
- **所有对外 HTTP 请求由 Rust 侧发出**。前端不做网络请求；CSP `connect-src` 不含外网，不要为图省事放宽。
- **CSP 有两份**（`src-tauri/tauri.conf.json` 的 `app.security.csp` 与 `ui/index.html` 的 meta），改一处必须同步另一处。`style-src 'self'` 会拦 `style="..."` 内联样式，动态颜色要走 CSSOM（`el.style.background = ...`），别用属性拼字符串。
- 配置在 `%APPDATA%\com.quickchat.app\config.json`，会话在 `sessions.json`，窗口位置在 `window.json`（三项都由 Rust 读写，前端只持内存状态）；旧格式迁移只写 `config.json.bak`，不删用户原始数据。会话/窗口文件解析失败一律退回默认值，不覆盖原文件。
- 协议差异只写在 `protocol.rs`，`main.rs` 不按协议分支（例外：`probe_chat` 里按协议设置探测用 token 上限的一处 match）。新增协议或新增消息形态 = 扩 `Protocol` 及 `endpoint`/`build_body`/`auth`/`parse_line`/`parse_models` 分支 + 单测。
- 前后端契约是 21 个 Tauri 命令：`get_config`、`set_config`、`key_status`、`set_key`、`hide_window`、`ask`、`list_models`、`test_connection`、`get_sessions`、`save_sessions`、`app_version`、`check_update`、`install_update`、`set_hotkey`、`get_autostart`、`set_autostart`、`reset_window`、`config_dir`、`set_pinned`、`set_view`、`stop_ask`；`ask` 通过 `Channel<StreamEvent>` 回传（`{"t":"Delta"|"Done"|"Error","v":...}`）。改签名或加命令要同步 `ui/app.js`。
- 已知限制：Anthropic 固定 `max_tokens: 2048`；模型列表只取第一页。属于待改进项，改动前说明方案。

## 规则补充

- 给 `protocol.rs` 的解析/构造逻辑加行为时，扩展现有 `#[cfg(test)] mod tests`，不新建测试文件。
- 不留调试探针；临时验证用 `QUICKCHAT_API_KEY` 或改后还原。
