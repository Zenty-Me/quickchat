# quickchat

按一下热键就能问的桌面小工具。Windows 单文件 exe（约 4 MB），Tauri v2 + WebView2，无前端打包器。

按 `Ctrl+Shift+Space` 弹出悬浮窗，回车发送，答案是流式的，支持 Markdown。按 Esc 或点到别处就消失，不打断当前工作。

## 特性

- **全局热键**：`Ctrl+Shift+Space` 唤出/隐藏，托盘常驻兜底
- **窗口内快捷键**：`Ctrl+N` 新建会话、`Ctrl+Shift+P` 钉住窗口（钉住后切走也不消失），设置页可改
- **完整历史**：同一会话的全部问答都在，流式渲染 Markdown（表格、任务列表、代码块）
- **多服务商**：可保存多份配置随时切换，支持三种协议

| 协议 | 接口地址填到 | 认证 |
| --- | --- | --- |
| OpenAI 兼容 | `https://api.openai.com/v1` | `Authorization: Bearer` |
| Anthropic | `https://api.anthropic.com/v1` | `x-api-key` + `anthropic-version` |
| Gemini | `https://generativelanguage.googleapis.com/v1beta` | `x-goog-api-key` |

OpenAI 兼容这一栏能覆盖通义千问、DeepSeek、Kimi、智谱、SiliconFlow、OpenRouter，以及本机的 Ollama（`http://127.0.0.1:11434/v1`）。

- **Key 不进前端**：请求全部由 Rust 侧发出，Key 存在 Windows 凭据管理器
- **测试连接 / 拉取模型**：填完地址和 Key 先验一遍，再把模型列表拉下来挑
- **单文件绿色版**：`bundle.active = false`，产出就是一个 exe，不写注册表

## 快速开始

系统要求：Windows 10/11（需要 WebView2 运行时，Win11 自带）

直接下最新版 `quickchat.exe` 放到一个单独的空文件夹里（放在单独目录，别直接丢桌面），双击运行。不用安装，没有安装程序。

从源码构建需要 Rust 1.77+ 和 MSVC 工具链：

```
git clone https://github.com/Zenty-Me/quickchat.git
cd quickchat\src-tauri
cargo build --release
# 产物：src-tauri\target\release\quickchat.exe
```

首次运行窗口会停在设置页，填服务商、地址、模型、Key 后保存即可。

## 使用

- `Ctrl+Shift+Space` 唤出/隐藏（设置页「快捷键」分类可录制修改，改完立即生效，不用重启），Esc 隐藏，失焦自动隐藏；钉住后不自动隐藏
- `Ctrl+N` 新建会话（输入框里没发出去的内容会清掉），`Ctrl+Shift+P` 钉住/取消钉住，两个键都只在窗口打开时生效
- 拖动顶栏空白处可移动窗口；窗口位置和大小在隐藏时自动记住，下次启动还原
- Enter 发送，Shift+Enter 换行；生成中可点「停止」
- 回答下方：复制（悬停或最后一条时显示）
- 托盘菜单：显示、设置、检查更新、开机自启、退出

## 设置

设置页左侧分五类：服务商、快捷键、窗口、更新、关于。

- **服务商**：卡片网格，点卡片即切换当前服务商，可保存多个；`＋ 添加服务商` 打开可搜索的预设目录（16 项，末尾是自定义），选中即建一份配置，字段都可改。每份配置包含名称、协议、接口地址、模型、API Key。
- **快捷键**：三组（全局唤出/隐藏、新建会话、钉住窗口）各点「录制」按下组合键，再点「保存」立即生效，不能重复。新全局热键被别的程序占用时会报错并保留原热键。
- **窗口**：开机自启开关；「重置」回到默认 760×440 居中尺寸。

对话跟会话一起存在本地，关掉再打开还在；会话栏可以切换、改名、删除。每轮请求只带当前会话最后 6 条消息作为上下文。

## 自动更新

启动时后台静默查一次 GitHub 最新 release（不打扰当前提问）；有新版本会把托盘菜单改成「有新版本 vX.Y.Z」并改 tooltip，点它或设置页底部的「检查更新」可看详情、下载并重启。也可以从托盘菜单直接点「检查更新」。

下载后按 GitHub 提供的 SHA-256 校验，通过才替换：旧 exe 改名为 `quickchat.old.exe` → 写入新文件 → 启动新进程并退出，下次启动自动删掉 `.old.exe`。校验失败不落地，替换失败自动回滚。发版时 asset 名固定为 `quickchat.exe`。

- exe 放在 `Program Files` 这类需管理员权限的目录时替换会失败，会提示原因；建议放在用户目录
- exe 无代码签名，首次运行会被 SmartScreen 报「未知发布者」
- 版本号只写在 `src-tauri/Cargo.toml`，发版时改它、打 tag、传新 exe 即可

## 服务商填写细节

- **接口地址填到版本号为止**，不要带 `/chat/completions`、`/messages` 这类端点路径
- **拉取模型**：按当前表单取的地址和 Key 拉一次列表，点模型框即可挑选；取不到就手填
- **测试连接**：验证当前表单（含还没保存的改动），先试模型列表，失败再试一次 1 token 的对话，按 401/403（Key 无效）、404（地址不对）、模型不存在、连不上分别给提示
- **预设里的模型名会过时**，直接改模型框即可

Anthropic 协议会带上 `max_tokens: 2048`（该协议必填），所以超长回答会在 2048 token 处截断。

## 配置与凭据

配置文件在 `%APPDATA%\com.quickchat.app\config.json`：

```json
{
  "hotkey": "Ctrl+Shift+Space",
  "active": "p1",
  "providers": [
    { "id": "p1", "name": "OpenAI", "protocol": "openai",
      "base_url": "https://api.openai.com/v1", "model": "gpt-4o-mini" }
  ]
}
```

- API Key 按服务商分开存在 Windows 凭据管理器（条目名 `<id>.quickchat`），不落配置文件；删除服务商会连带删除它的 Key
- 旧版单服务商配置（只有 `base_url` / `model`）首次启动自动迁移：原文件备份为 `config.json.bak`，旧 Key 挪到新档案下。回滚就用 `.bak` 覆盖 `config.json`
- 环境变量 `QUICKCHAT_API_KEY` 可作为任意服务商的 Key 兜底（调试用，优先级低于凭据管理器）
- 窗口位置与大小另外存在 `window.json`（`{ x, y, w, h }` 物理像素），会话存在 `sessions.json`；两者解析失败都退回默认值，不覆盖原文件

## 结构

```
ui/                         静态前端，无打包器
  index.html                问答页 + 设置页两个视图
  app.js                    状态机、流式渲染、手写 Markdown
  presets.js                服务商目录、协议推断
  style.css                 深色主题
src-tauri/src/main.rs       热键、托盘、配置与凭据、Tauri 命令、流式转发
src-tauri/src/protocol.rs   三种协议的端点/请求体/认证头/增量解析（含单测）
```

## 已知限制

- 仅 Windows；exe 未签名，SmartScreen 可能拦截，选“仍要运行”
- 模型列表只取第一页（多数服务商的 `/models` 就一页）
- 长时间回答受 Anthropic 的 `max_tokens: 2048` 限制

## 许可

MIT