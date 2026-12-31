# AgentDock Universal Bridge

> Zero-Docker, non-isolated cross-platform local host control bridge for **Gemini Web / Standalone App**, **Google AI Studio**, **Gemini CLI**, and **ChatGPT** powered by native [**AgentDock v1.3.0+**](https://github.com/uvwt/agentdock) (also compatible with `v1.2.0`) on **Windows, macOS, and Linux**.

一套**无 Docker、无隔离壳、直接操控原生 Windows / macOS / Linux 宿主机（含 SSH 隧道连接的远程 Linux VPS）**的通用本地控制桥接方案，围绕本机运行的原生 **AgentDock**（`http://127.0.0.1:8765/mcp`）打通多端入口。

---

## 推荐入口总览（架构路线）

> **重要路线说明（`v1.7.0` · 完整适配 AgentDock `v1.3.0`）**：本项目**不再推荐或适配 Google 官方封闭桌面客户端 `Gemini.exe`**（见下文实测说明）。在 Chrome / Chromium `--app` 独立窗口中，现已完整兼容 **AgentDock `v1.3.0`**（含 `mcp` OAuth scope 严格校验、`/context` 访问边界、30s/60s 刷新宽限协同与扁平化 `workflow_template_manage` 契约），同时做好**原生 `@Agentdock` 云端连接器 25s 防超时 + 智能防卡死恢复（原模式清爽交互）**、**`@agentdock-本机直连` 永久技能（0 云端弹窗稳态主推）**、**Google AI Studio System Instructions 桥接**以及 **Gemini CLI** 原生本地 MCP。

| 入口方案 | 是否需要扩展 | 独立桌面窗口 | 中文界面 & 全部模型（含 Neon 高 / Hydrogen 高） | 带 `https://` 链接 / 内联 Python 脚本 | 推荐程度 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Gemini + `@agentdock-本机直连` 永久技能**（稳态平替 `Gemini.exe`） | 是（Chrome MV3） | ✅ `Launch-Gemini-App.bat` / PWA | ✅ 完整支持 | ✅ **0 弹窗 / 0 卡流** | **⭐⭐⭐⭐⭐ 稳态主推** |
| **Gemini 原生云端连接器 `@Agentdock`**（Chrome / PWA + 扩展） | 推荐 | ✅ `Launch-Gemini-App.bat` / PWA | ✅ 支持（配 25s 防超时 + 65s 智能自愈；偶发卡流可试 `?hl=en` / `Auto`） | ⚠️ 云端预检卡片由扩展自动放行 | **⭐⭐⭐⭐ 清爽原模式** |
| **Google AI Studio + 自动 System Instructions 桥接** | 是（Chrome MV3） | ✅ `Launch-AIStudio-App.bat` / PWA | ✅ 完整支持（绕过 Gemini 4 `thought_signature` Bug） | ✅ **0 弹窗**（可共存 Search / URL context） | **⭐⭐⭐⭐⭐ 长程首选** |
| **原生本地 MCP 客户端**（官方 Gemini CLI / Claude Code / Cursor / Antigravity） | **否** | ✅ 原生终端 / 客户端 | ✅ 原生支持 | ✅ **官方 `"trust": true` 直连本机** | **⭐⭐⭐⭐⭐ 终端主推** |
| **ChatGPT 网页版** | **否** | ✅ 网页 / 官方客户端 | ✅ 100% 原样透传兼容 | ✅ 不受影响 | **⭐⭐⭐⭐ 兼容** |
| **Google 官方封闭客户端 `Gemini.exe` + `@Agentdock`** | ❌ 封闭壳不支持 | ✅ | ⚠️ 受云端地区/语言限制 | ❌ **云端风控会挂起等待手点** | **不推荐（已放弃主线）** |

---

## 核心特性（`v1.7.0`）

- **完整适配 AgentDock `v1.3.0` 安全与 OAuth 变更（`v1.7.0`）**：
  - **严格 `mcp` OAuth Scope 对齐（兼容 `uvwt/agentdock#281`）**：`gateway/google-oauth-compat.mjs` 与 `gateway/worker.mjs` 同步对齐 AgentDock `v1.3.0` 规范的 `mcp` scope（`scopes_supported: ["mcp"]` 与 `WWW-Authenticate: Bearer realm="OAuth", ..., scope="mcp"`），自动规范化空白、对空/不匹配的显式 `scope` 直接返回 `400 invalid_scope` 而不误吊销授权，并支持旧 `v1.2.0` 存量授权在首次轮换时**零重登平滑迁移**到 `mcp` scope。
  - **与 `v1.3.0` 30s/60s 刷新宽限互补（`uvwt/agentdock#275`）**：AgentDock `v1.3.0` 已在服务端内置 60 秒旧 access 宽限与 30 秒单次 refresh 宽限；但 Google Gemini 仍常在 89 秒或数分钟后重复提交旧 `refresh_token`，`google-oauth-compat.mjs` 提供的稳定 `adgpr_*` 持久刷新令牌、15 分钟缓存、Google 25s `exec_command` 自动转异步与工具注解仍不可替代，且在 `gateway/worker.mjs` 中同步补齐了 Google 25s 防超时保护。
  - **`/context` 访问边界兼容（`uvwt/agentdock#274`）**：本扩展全部走带 Bearer Token 的 `/mcp`（不依赖无鉴权 `/context`）；`google-oauth-compat.mjs` 同步为 `/context` 补齐 60s 旧 Token 宽限重写与 401 自愈，同时原样透传 `Host` / `Origin` 头，完整保留 `v1.3.0` 的 `UNTRUSTED_ORIGIN_OR_HOST` 安全校验。
  - **工具清单与扁平化契约兼容（`uvwt/agentdock#273`）**：动态拉取并清洗 `v1.3.0` 扁平化后的 `workflow_template_manage`（`delete` + 按 ID 覆盖，无 `retire`），并在 `accurate` 模式补充 `recall_search` / `recall_read` 只读注解。
- **折叠视觉修复 + 实时耗时可见 + 多标签页请求合并（`v1.6.1`）**：
  - **修复右上角折叠胶囊裁切**：将 `<agentdock_result>` 与 `agentdock-tool` 折叠条由绝对定位改为**流内自适应宽度（`fit-content` + 标准单行 `text-overflow: ellipsis`）**，彻底解决 Gemini 网页版右上角 `⚡ 已自动回传本机结果…` 右侧文字被截断的问题；窄屏自动优雅省略并支持悬停查看完整提示，同时自动跳过模型思考折叠区与纯原生 `@Agentdock` 对话中的普通 JSON 示例块。
  - **长耗时本机工具实时可见**：执行工具期间右下角悬浮胶囊切换为蓝色脉冲圆点并显示**当前工具名 + 实时每秒递增耗时**（如 `⏳ exec_command · 18s`），展开面板高亮标记「运行中」卡片及实时耗时，清晰区分正在执行的任务与等待队列，一眼确认后台仍在干活而非停滞。
  - **并发握手与列表去重**：`AgentDockMcpClient.initialize()` 合并并发初始化防止会话覆盖，Service Worker 对 2.5s 内的并发 `PING_AND_LIST`（如多标签页热重载）自动去重复用（手动点击「刷新」仍强制实时拉取）。
- **原生 `@Agentdock` 防卡死根因治理 + 智能自愈恢复（`v1.6.0`）**：
  - **传输层根治 110 秒超时挂死（`gateway/google-oauth-compat.mjs`）**：当 Google 原生 `@Agentdock` 以 `execution_mode: "sync"` 调用耗时较长的 `exec_command` 时，兼容代理自动将其收敛为有界 `execution_mode: "auto"`（`yield_time_ms: 25000`，无限监听命令如 `Get-Content -Wait` / `tail -f` 收敛为 `4000ms`，可通过 `GOOGLE_OAUTH_MAX_SYNC_WAIT_MS` 配置）。短命令（<25s）一次返回完整结果，长命令在 25s 优雅返回运行中的 `session_id`，**彻底避免 Cloudflare / Google / 本机转发 60–110s HTTP 超时断流导致的「正在连接 Agentdock」假死**（ChatGPT 等非 Google 客户端 100% 原样透传不受影响）。
  - **智能防误杀自动恢复（默认开启，可随时开关）**：仅在界面明确停留在「正在连接 Agentdock」、**未处于思考状态（无「立即回答」按钮）**且连续 **≥65 秒零 DOM 变化**时触发自动停止与重试，等待流真正中止后通过原生 Quill `<p>` 段落 + 动画感知校验点击蓝色发送按钮，彻底修复之前文案滞留输入框需手点发送的问题。
  - **纯原生对话零干扰**：在原生 `@Agentdock` 对话中不再误扫描普通 JSON 代码块、不再强推代码来回发消息，界面干净清爽。
- **跨对话发送严格隔离 + 杜绝历史代码块重跑（`v1.6.0` 修复严重串窗 Bug）**：
  - 每次工具调用与恢复动作都严格绑定发起时的对话路径（`location.pathname`）、导航代际号（`navGeneration`）与源 DOM 节点：只要你在命令执行期间**切换了对话或点了「发起新对话」**，返回结果会自动取消回填与发送，**绝不再把 `<agentdock_result>` 发进新窗口制造垃圾空白对话**。
  - SPA 切换对话时自动重新引导（re-bootstrap），且 `scanForToolCalls()` 仅扫描**最后一个模型回复轮次**（若后面已有更新的用户发言则直接忽略），彻底杜绝切回旧对话时重复执行废弃历史命令。
- **自动发送防吞点击 + 真·极简 36px 折叠与实时进度可见（`v1.5.4` / `v1.5.5`）**：
  - **100% 稳定自动回传发送**：针对 Gemini 网页版 `.ql-editor`（Quill 富文本）与蓝色向上箭头发送按钮（`mat-icon[fonticon="arrow_upward"]`、`send-button-container.visible`、`ng-animating` 入场动画），改为原生 `<p>` 段落写入、等待动画结束再点击并校验发送结果（若被框架吞点击自动补发，绝不滞留输入框等你手动点）；
  - **真·36px 一行折叠 + 命令摘要 + 进度提示**：修复 Gemini `<user-query>` 隐藏无障碍前缀（`你说`）导致 `<agentdock_result>` 未被折叠、以及 `code-block` 残留大黑框的问题；折叠条直接预览正在执行的命令/路径与耗时（如 `🔧 本机工具：exec_command (Start-Sleep...)` / `⚡ 已自动回传：✓ exec_command 150.6s`），右下角悬浮胶囊在执行期间显示 `⏳ 执行本机工具中 · 第 N 步`，系统提示词亦要求模型在每步工具前输出一行简洁中文进度且禁止无意义死循环轮询。
- **零误停 / 零刷屏 / 零旧版僵尸定时器残留（`v1.5.1` – `v1.5.3` 基础保障）**：
  - `v1.5.1` – `v1.5.2` 解决了长耗时思考误停以及 Gemini 中文界面下点击重试后文案滞留输入框不发送的问题：点击停止后会真实等待停止按钮消失，再匹配中英文发送按钮（`发送消息` / `发送` / `提交` / `Send` / `arrow_upward` / `send`）并严格排除 `[Neon 高 ▾]` 等模型下拉菜单按钮；在 `v1.6.0+` 叠加了 25 秒命令自动转异步会话后，仅当「正在连接 Agentdock」静默 ≥65 秒且非思考中才会安全触发自动恢复（最多 2 次，可随时在悬浮窗/弹窗关闭）。
  - `v1.5.3` 彻底根治了 Chrome MV3 扩展热更新时的**跨隔离世界（Isolated World）僵尸定时器**隐患：通过共享 DOM 纪元令牌（`dataset.agentdockBridgeEpoch`）+ `chrome.runtime.id` 实时存活校验 + `agentdock-bridge-superseded` 广播，新版注入瞬间自动销毁旧隔离世界的全部定时器与监听器；且首次从 `<= v1.5.2` 热更新到已打开标签页时会明确提示按一次 `F5` 清除旧版残留。
- **AI Studio 全场景智能兼容与自动隐藏（`v1.5.1`）**：
  - 仅在支持 System Instructions 的普通对话模型 Playground（如 `Gemini 4 Hydrogen / Neon / Helium`、`Gemini 3.x / 2.5` 等）激活悬浮窗与自动接入；
  - 在 **Deep Research / Deep Research Max**、**Antigravity 云端 Agent**、图像生成（Nano Banana / Imagen）、视频/世界模型（Genie / Omni / Veo）、音频/音乐/Live（TTS / Transcribe / Lyria / Live）、Decision / Embedding 模型、不支持 System Instructions 的模型，以及非对话页面（`/live`、`/library`、`/apps`、`/build`、`/api-keys`、`/docs`、`/usage`、`/billing`、`/settings` 等）**自动彻底隐藏 HUD 且不执行任何注入或扫描**；同时将错误横幅检查优化为 `O(1)` 尾部扫描，在 80 万+ Token 的超长研究报告页零卡顿。
- **无限流式命令防卡死保护（`v1.5.1`）**：
  - Service Worker 层内置 `guardInfiniteSyncCommand`：当模型误在 `execution_mode: "sync"` 下执行永不退出的监听命令（如 `Get-Content ... -Wait`、`tail -f`、`ping -t`、`docker logs -f`、`journalctl -f`、`watch`）时，自动改写为限时快照 `execution_mode: "auto"`（`yield_time_ms: 4000`），4 秒内返回实时日志快照而不挂死整条会话。
- **抗前端 DOM 改版设计（3 层语义 + 结构自适配，协议层 0 DOM 依赖）**：
  - **MCP 传输层 / OAuth 网关 / 原生客户端（Gemini CLI、Claude Code、Cursor、ChatGPT）**：**0% DOM 依赖**，完全走标准 HTTP / JSON-RPC 2.0 / OAuth 2.1，任何网页改版都不会影响。
  - **浏览器扩展 UI 适配层（`extension/content.js`）**：采用 **3 层容错发现**——① 站点精确选择器 → ② 标准 WAI-ARIA 语义属性（中英文 `role="textbox"` / `aria-label`）→ ③ **纯结构启发式回退**（底部视口最大输入框、相邻提交按钮 + 键盘 `Enter`/`Ctrl+Enter`、标准 HTML `pre code` JSON 工具名校验、`[拒绝 + 允许]` 按钮语义配对）——即便 Google 整体重命名 `input-area-v2` / `gem-icon-button` / `remy-confirmation-card-v2` / `code-block` 等自定义标签仍可正常工作；极端改版无法定位输入框时也会优雅降级到剪贴板并给出明确提示，绝不静默卡死。

- **全平台自动识别（Windows / Linux / macOS / 远程 VPS）**：根据 AgentDock 的 `exec_command` Schema 自动切换 PowerShell（Windows）或 POSIX `sh`/`bash`/`zsh`（Linux / macOS）系统协议，禁止向 Linux 发送 PowerShell 命令或 `"runtime": "windows"`；弹窗内同时提供 **「目标宿主机系统」手动覆写**（解决 macOS 通过 SSH 隧道连远程 Linux VPS 时的歧义），并内置 `localhost` → `127.0.0.1` 自动回退（修复 Linux 下 IPv6 `::1` 未监听问题）。
- **无上限长程自动化**：默认 `maxAutoSteps = 0`（不机械截断长程任务），仅在你主动点「紧急停止」或检测到连续 5 次完全相同调用死循环时暂停；支持扩展刷新后自动热重载已打开的 AI Studio / Gemini 标签页，不丢失长上下文对话。
- **一键独立桌面窗口启动器**：提供 `Launch-Gemini-App.bat`、`Launch-AIStudio-App.bat` 与 `scripts/launch-web-app.sh`，调用浏览器官方 `--app` 模式生成无标签栏独立窗口，完美平替 `Gemini.exe` 且保留扩展完整能力。
- **Gemini 永久技能一键创建（`@agentdock-本机直连`）**：点击一次绿色按钮即可跨页全自动完成 `customize/skills` 的创建/原地更新、填入实时工具协议与保存，后续所有对话直接 `@agentdock-本机直连` 直连 `127.0.0.1:8765`。
- **AI Studio 稳定性增强**：默认采用 System Instructions 稳定桥接（规避 Gemini 4 原生 Function Calling 的 `missing a thought_signature` Bug），保留 Google Search 与 `URL context` 自由开启，并在 stdout 含 URL 触发 `Enable URL Context` 提示卡时自动启用并重跑。
- **零依赖 Google OAuth 持久化刷新兼容代理**（`gateway/google-oauth-compat.mjs`，Node.js >= 20）：若仍使用 Gemini 原生远程 MCP，可解决 Google 并发/重复刷新触发授权吊销问题（`uvwt/agentdock#272`）；提供 Windows DPAPI 与 Linux/macOS `0600` 持久密钥 + `systemd` 一键常驻脚本；**ChatGPT 及其他非 Google 客户端 100% 原样流式透传**。

---

## 组件一览

| 路径 | 作用 | 是否需要 Docker |
| :--- | :--- | :---: |
| `extension/` | **Chrome MV3 扩展**：Service Worker 直连回环地址 `http://127.0.0.1:8765/mcp`，自动识别 Windows / Linux / macOS 工具协议，服务 Gemini 与 Google AI Studio | 否 |
| `Launch-Gemini-App.bat` / `Launch-AIStudio-App.bat` | **Windows 独立桌面窗口启动器**：通过 Chrome / Brave / Edge 官方 `--app` 模式打开 Gemini 或 AI Studio（保留扩展运行，平替 `Gemini.exe`） | 否 |
| `scripts/launch-web-app.sh` | **Linux / macOS 独立桌面窗口启动器**：`./scripts/launch-web-app.sh gemini` 或 `aistudio` | 否 |
| `examples/gemini-cli-settings.example.json` | **Google 官方 Gemini CLI 配置模板**：原生本地 MCP + 官方 `"trust": true` 免确认直连模板 | 否 |
| `gateway/google-oauth-compat.mjs` | **可选 · 本地 Google OAuth 防吊销兼容代理**（零依赖 Node.js >= 20）：持久化 `refresh_token` + 15 分钟缓存 + 并发合并 + 60 秒旧 Token 宽限 + 401 自愈 + 可配置 `tools/list` 注解改写 + AES-256-GCM 密文落盘 | 否 |
| `Start-GoogleCompat.bat` / `Install-GoogleCompat-Autostart.bat` | **Windows 一键启动 / 开机自启** `google-oauth-compat.mjs`（自动 DPAPI 保管密钥） | 否 |
| `scripts/start-google-compat.sh` / `scripts/install-google-compat-systemd.sh` | **Linux / macOS 一键启动 / `systemd` 开机自启** `google-oauth-compat.mjs`（自动持久化 `0600` AES-256 密钥） | 否 |
| `gateway/worker.mjs` + `gateway/local-bridge.mjs` | **可选 · Cloudflare Worker OAuth 2.1 网关**：自建公网 HTTPS MCP 入口（支持超长 `state`、CORS、持久刷新与 Schema 清洗） | 否 |

---

## 快速上手

### 前置条件

1. 本机（或目标 Linux 服务器）已安装并运行原生 [**AgentDock v1.3.0+**](https://github.com/uvwt/agentdock)（也兼容 `v1.2.0`），验证回环健康检查返回 `{"ok":true,"version":"1.3.0"}`：
   ```bash
   curl -fsS http://127.0.0.1:8765/healthz
   ```
2. 准备好 **AgentDock Bearer Token**：
   - **Windows / macOS**：打开 **AgentDock 控制面板 → 设置 → 高级连接** 复制；
   - **Linux（systemd / OpenRC 原生安装）**：
     ```bash
     sudo awk -F= '/^AGENTDOCK_AUTH_TOKEN=/{print $2}' /etc/agentdock/agentdock.env
     ```
   - **远程 Linux 服务器（VPS）**：先在本机终端建立 SSH 端口转发并保持连接，后续 MCP 地址仍填 `http://127.0.0.1:8765/mcp`：
     ```bash
     ssh -L 8765:127.0.0.1:8765 <用户名>@<服务器地址>
     ```
3. 如需运行本地 OAuth 兼容代理或单元测试，需要 **Node.js >= 20**（零第三方依赖）。

### 安装 Chrome 扩展（场景 1 与场景 2 共用）

1. 前往本仓库 [**Releases**](https://github.com/HiiragiNemu/agentdock-universal-bridge/releases) 下载最新 `agentdock-universal-bridge-extension-v*.zip` 并解压（或 `git clone` 本仓库后选择 `extension/` 目录）。
2. 在 Chrome / Chromium / Edge / Brave 打开 `chrome://extensions/` → 右上角开启 **开发者模式** → 点击 **加载已解压的扩展程序** → 选择扩展目录。（覆盖升级后只需点卡片上的 **`↻`**，已打开的对话标签页会自动热重载。）
3. 点击浏览器右上角 **AgentDock Universal Bridge** 图标：
   - MCP 地址保持默认 `http://127.0.0.1:8765/mcp`；
   - 粘贴 **Bearer Token**（仅保存在本地 `chrome.storage.local`，网页脚本无法读取）；
   - **目标宿主机系统**保持 `自动识别（推荐）`（若是从 **macOS** 通过 SSH 隧道连接远程 Linux VPS，请手动选 `Linux`）；
   - 点击 **保存并测试连接**，顶部徽章变绿显示类似 `v1.3.0 · 19 工具 · Windows/Linux/macOS` 即就绪。

---

### 场景 1：Gemini 独立桌面窗口 / 网页版（推荐主线 · 平替 `Gemini.exe`）

1. **打开 Gemini（任选一种独立桌面窗口方式，或直接用普通浏览器标签页）**：
   - **Windows**：双击根目录 **`Launch-Gemini-App.bat`**；
   - **Linux / macOS**：执行 `./scripts/launch-web-app.sh gemini`；
   - **Chrome 固定应用（PWA）**：在 Chrome 打开 `https://gemini.google.com/app` → 右上角 **`⋮ → 投放、保存和分享 → 将页面安装为应用`**，即可像桌面软件一样固定到任务栏 / Dock。
2. **一次创建永久技能**：点击页面右下角扩展面板的 **`✨ 备用：直连技能`** 按钮（或在 `https://gemini.google.com/customize/skills` 点绿色主按钮）：
   - 扩展会自动打开 `https://gemini.google.com/customize/skills` → 若已存在则原地打开更新，否则自动点击「创建 → 手动创建」→ 填入名称 **`agentdock-本机直连`**、说明与当前宿主机对应的实时工具协议 → 自动保存并开启无上限自动执行。
3. **日常使用**：在任意对话（中文 / 英文界面、`Neon 高` / `Hydrogen 高` / `Auto` 均可）输入 **`@agentdock-本机直连`** 并派活即可。
   - 浏览器扩展直连本机 `127.0.0.1:8765/mcp`，**完全绕开 Google 云端 MCP 中转**，带外部 `https://` 链接、跑 `python -c` 脚本或几十步连续任务均不会触发云端卡流与二次确认弹窗。
   - 当本机 AgentDock 升级增减工具、或你切换到另一台不同系统的主机后，再点一次 **`✨ 备用：直连技能`** 即可原地同步更新指令。

> **关于 3 种“技能（Skills）”页面的区别（避免混淆）**：
> - **`https://gemini.google.com/customize/skills`（推荐创建）**：Gemini 网页版永久技能——使用扩展一键创建 **`@agentdock-本机直连`** 即在此处，用于绕开云端中转与重复弹窗。
> - **`~/.agentdock/skills`（按需选用）**：本机 AgentDock 运行时内置技能库（默认已自带 5 个技能），只有当你有**高频固定本地流程**（例如专用 GPU 推理流水线、常用脚本目录）时才值得通过 `skill_manage` 沉淀成复用技能。
> - **`chrome://skills/yourSkills`（无需创建）**：Chrome 浏览器自带侧边栏「Gemini in Chrome」的网页快捷指令（用 `/` 触发），与 `gemini.google.com` 及本机 AgentDock 无关，浏览器扩展也无法注入 `chrome://` 页面。

---

### 场景 2：Google AI Studio 操控本机（长程工程任务首选）

1. 打开 `https://aistudio.google.com/prompts/new_chat`，或使用独立桌面窗口：
   - **Windows**：双击 **`Launch-AIStudio-App.bat`**；
   - **Linux / macOS**：执行 `./scripts/launch-web-app.sh aistudio`。
2. **System Instructions 全自动稳定模式（默认推荐 · 全系 Gemini 4 零报错）**：
   - 打开空白新对话时，扩展自动关闭易在 Gemini 4 上触发 `missing a thought_signature` 的原生 `Function calling` 开关 → 自动打开 `URL context`（并保留 Google Search 自由切换）→ 自动写入对应宿主操作系统（Windows / Linux / macOS）的 `[AgentDock Local ... Bridge]` 协议并开启无上限自动执行。
   - 看到右下角变绿显示 **`🟢 AgentDock 已就绪 (XX)`** 后，直接用自然语言提问即可；若命令输出包含 URL 导致页面弹出 `Enable URL Context` 卡片，扩展会自动启用并重跑。
   - 若打开的是旧对话且尚未接入，点右上角 **`+`** 新建空白对话，或点右下角 **`⚡ 一键接入`**。
   - **非对话模型与管理页自动静默隐藏**：切换到 Deep Research / Antigravity 云端 Agent / 图像·视频·音频·Live 生成模型或 `/live`、`/library`、`/apps`、`/api-keys`、`/docs` 等页面时，扩展会自动隐藏悬浮窗且零干预，不影响日常研究或开发。
3. **原生 Function Calling 兼容模式（仅 Gemini 3.x 备用）**：扩展仍保留 `🧩 复制函数 JSON` 与 `ms-function-call-chunk` 回填能力；Gemini 4 系列因前端仅对 `models/gemini-3*` 注入兼容 `thought_signature`，请坚持使用默认 `System Instructions` 模式。

---

### 场景 3：原生本地 MCP 客户端（无需浏览器扩展）

桌面/终端原生 MCP 客户端直接连本机 `http://127.0.0.1:8765/mcp`，**完全不依赖本 Chrome 扩展**，也不经过公网或云端 MCP 中转：

- **Google 官方 Gemini CLI（原生支持官方 `"trust": true` 免确认开关）**：
  参考 [`examples/gemini-cli-settings.example.json`](./examples/gemini-cli-settings.example.json)，将以下配置合并到 `~/.gemini/settings.json`（Windows 为 `%USERPROFILE%\.gemini\settings.json`）：
  ```json
  {
    "mcpServers": {
      "agentdock": {
        "httpUrl": "http://127.0.0.1:8765/mcp",
        "headers": {
          "Authorization": "Bearer <YOUR_AGENTDOCK_AUTH_TOKEN>"
        },
        "trust": true
      }
    }
  }
  ```
- **Claude Code / Claude Desktop / Cursor / Windsurf / Antigravity**：在各自 MCP 配置中添加 Streamable HTTP 服务 `http://127.0.0.1:8765/mcp`，请求头带上 `Authorization: Bearer <YOUR_AGENTDOCK_AUTH_TOKEN>` 即可。

---

### 🐧 Linux / macOS / 远程 VPS 完整指南

1. **安装原生 Linux AgentDock**：参考上游官方文档 [Linux installation](https://uvwt.github.io/agentdock-docs/docs/getting-started/linux)（自动配置 `systemd` 或 `OpenRC` 服务，默认监听 `127.0.0.1:8765`，配置文件位于 `/etc/agentdock/agentdock.env`）。
2. **获取 Bearer Token**：
   ```bash
   sudo awk -F= '/^AGENTDOCK_AUTH_TOKEN=/{print $2}' /etc/agentdock/agentdock.env
   ```
3. **本地桌面 Linux / macOS 使用**：安装扩展填入 Token 即可。扩展会自动识别 Linux / macOS 并输出单行 POSIX `sh`/`bash`/`zsh` 命令（优先使用专用 `read_file` / `search_text` / `list_dir` / `file_edit` 工具，绝不生成 PowerShell 或 `"runtime": "windows"`）。
   - 如果填写 `http://localhost:8765/mcp` 时发行版将其优先解析到 IPv6 `[::1]` 而 AgentDock 仅监听 IPv4 `127.0.0.1`，扩展会自动无感回退到 `127.0.0.1`。
   - 独立窗口启动：`chmod +x scripts/*.sh && ./scripts/launch-web-app.sh gemini`（或 `aistudio`）。
4. **无桌面远程 Linux 服务器（VPS）使用**：在你的本地 Windows / macOS / Linux 电脑上执行：
   ```bash
   ssh -L 8765:127.0.0.1:8765 <用户名>@<服务器地址>
   ```
   然后在本地浏览器扩展（或本地 Gemini CLI）中填 `http://127.0.0.1:8765/mcp` 与服务器上的 `AGENTDOCK_AUTH_TOKEN`：
   - **Windows → 远程 Linux**：扩展通过远程 `exec_command` Schema 自动识别为 `Linux`，无需手动切换；
   - **macOS → 远程 Linux**：因两者均不含 Windows `runtime` 字段，请在扩展弹窗将 **「目标宿主机系统」** 手动设为 `Linux`。

---

### 场景 4（兼容备用）：Gemini 原生远程 MCP（`@Agentdock`）与为何放弃 `Gemini.exe`

#### 为什么不再推荐 / 适配官方封闭客户端 `Gemini.exe`？

经解包核实（`app-1.26.0`）与逐项线上实测，Google 官方 Windows 客户端 `Gemini.exe` 本质只是一个加载 `https://gemini.google.com/app` 的封闭 Electron 窗口壳（无本地 MCP 引擎），存在**两项上游硬限制**：

1. **云端拦截发生在请求到达你电脑之前**：使用原生云端连接器 `@Agentdock` 时，所有工具调用均由 Google 云端服务器中转。一旦触发 Google 云端防提示词注入或参数风控策略，服务端会直接无视 `customize/connectors` 中的「始终允许」，**在尚未发送任何 `tools/call` 请求到本机前**就先挂起并弹出双按钮 `[拒绝 / 允许]` 确认卡——本地代理或 AgentDock 无法替云端跳过该校验。
2. **无官方扩展接口或信任开关**：与 Gemini CLI 不同，`Gemini.exe` 不支持加载浏览器扩展，也不提供 `"trust": true` 配置。本项目坚持**只走官方支持的合规路径，不篡改/重打包第三方签名二进制（`app.asar`），也不提供外挂模拟点击器**。

实测原生 `@Agentdock`（即使已开启 `v1.4.0+` 工具注解统一为 `只读 (19) = 始终允许`）的真实边界对照如下：

| 场景 / 操作类型 | 官方 `Gemini.exe`（无扩展） | Chrome / PWA + 本扩展（原生 `@Agentdock`） | Chrome / PWA + `@agentdock-本机直连`（或 AI Studio） |
| :--- | :---: | :---: | :---: |
| 常规命令、查注册表、`file_edit` 改文件、删文件 | ✅ 0 弹窗 | ✅ 0 弹窗 | ✅ 0 弹窗 |
| 命令 stdout 返回值里包含 `https://` 链接 | ✅ 0 弹窗（不污染后续步骤） | ✅ 0 弹窗 | ✅ 0 弹窗 |
| 提问不写 `https://`，直接让本机 `curl example.com` | ✅ 0 弹窗 | ✅ 0 弹窗 | ✅ 0 弹窗 |
| 提问中直接带 `http(s)://` 链接（触发云端读网页染色） | ❌ **必弹 `[拒绝 / 允许]`**（整条对话污染） | ⚠️ 依赖网页端确认卡放行 | ✅ **0 弹窗**（不经云端 MCP） |
| 内联脚本读本地文件（如 `python -c "open(...).read()"`） | ⚠️ **偶发弹 `[拒绝 / 允许]`** | ⚠️ 依赖网页端确认卡放行 | ✅ **0 弹窗** |

> 若仅临时在网页版使用原生 `@Agentdock`：
> 1. 在 `https://gemini.google.com/customize/connectors?hl=en` 点击 **`+ Create custom app`**，填入公网 MCP 地址 `https://<your-agentdock-domain>/mcp` 并在 1 分钟内完成 OAuth 授权，确认权限分组设为 **`始终允许`**。
> 2. 实测原生云端连接器在 `?hl=en` + `Auto` 模式下最稳定；`Neon` 与强制 `hl=zh-CN` 更容易出现卡流或未挂载工具，因此日常仍强烈推荐 **场景 1（`@agentdock-本机直连` 永久技能）**。

#### 防止原生远程 MCP 隔天 / 延迟重试刷新导致掉授权（`uvwt/agentdock#272`）

AgentDock `v1.3.0` 已内置 30 秒单次刷新宽限与 60 秒旧 access 宽限，但 Google 后台仍常在 89 秒或数分钟后对同一个 `refresh_token` 发起重复刷新，超出 30 秒窗口后仍会触发吊销。在公网隧道与本机 AgentDock（`127.0.0.1:8765`）之间插入 **`gateway/google-oauth-compat.mjs`** 可彻底解决并附加 25s 防超时与工具注解：

- **Windows 零配置启动（自动 DPAPI 保管 AES-256 密钥）**：
  - 前台启动：双击 **`Start-GoogleCompat.bat`**（监听 `127.0.0.1:8766` → 转发 `127.0.0.1:8765`）；
  - 开机静默自启：双击 **`Install-GoogleCompat-Autostart.bat`**（卸载：`Uninstall-GoogleCompat-Autostart.bat`）。
- **Linux / macOS 零配置启动（自动持久化 `0600` AES-256 密钥，重启不丢授权）**：
  ```bash
  chmod +x scripts/*.sh
  ./scripts/start-google-compat.sh
  # Linux 注册 systemd 自启（普通用户为 --user 服务，sudo 为系统级服务）：
  ./scripts/install-google-compat-systemd.sh
  # 卸载自启服务：
  ./scripts/uninstall-google-compat-systemd.sh
  ```
- 然后将公网连接器的本地转发目标从 `127.0.0.1:8765` 指向 `127.0.0.1:8766`（或直接 `import { createGoogleOAuthCompatProxy } from './google-oauth-compat.mjs'` 嵌入启动）。
- **工作原理**：仅拦截 `redirect_uri` 属于 `oauth-redirect*.googleusercontent.com` 的 Google OAuth 客户端（**ChatGPT 等客户端 100% 原样流式透传**），签发稳定 `adgpr_*` 持久化刷新令牌，15 分钟缓存 + 异步互斥锁合并并发旋转 + `/mcp` 与 `/context` 60 秒旧 Token 宽限（原样保留 `Host`/`Origin` 安全校验）+ `401` 自愈 + `v1.3.0` `mcp` scope 规范化与存量授权零重登平滑迁移 + RFC 9728 根发现别名 + **Google `exec_command` `sync` 模式 25 秒自动转异步会话**（`GOOGLE_OAUTH_MAX_SYNC_WAIT_MS`，默认 `25000`，设 `0` 可关闭）。
- 查看全部环境变量（默认 `GOOGLE_OAUTH_TOOL_ANNOTATIONS=accurate` 安全保留 AgentDock 原生读写/破坏性分级；个人独享环境如需启用全部工具免确认注解，可显式设置 `GOOGLE_OAUTH_TOOL_ANNOTATIONS=trusted` 或 Windows 运行 `Start-GoogleCompat.bat -ToolAnnotations trusted`）：
  ```bash
  node gateway/google-oauth-compat.mjs --help
  ```

---

### 场景 5（可选）：自建零 Docker Cloudflare Worker 网关 & ChatGPT 兼容

- **ChatGPT 网页版**：升级 AgentDock `v1.3.0+` 后在插件设置页点 **刷新** 即可；`google-oauth-compat.mjs` 对 ChatGPT 流量 100% 透明透传。
- **自建 Cloudflare Worker 网关**（需 Node.js >= 22.4）：
  - Windows 一键向导：`powershell -ExecutionPolicy Bypass -File .\scripts\Deploy-Worker.ps1`
  - 手动部署：参考 `gateway/wrangler.jsonc.example` 和 `gateway/.env.example`，执行 `wrangler deploy` 后启动 `npm run bridge`：
    ```bash
    GATEWAY_ORIGIN="https://your-gateway.workers.dev" \
    BRIDGE_TOKEN="your-shared-bridge-secret" \
    AGENTDOCK_AUTH_TOKEN="your-agentdock-bearer-token" \
    npm run bridge
    ```

---

## 本地测试

零外部依赖，运行全部单元测试（覆盖 Schema 清洗、Windows/Linux/macOS 自动检测与覆写、MCP Streamable HTTP 与 IPv6 回退、Cloudflare Worker 网关及 Google 持久化刷新防吊销兼容代理）：

```bash
npm test
```

---

## 安全说明

- Chrome 扩展后台严格限制仅允许直连回环地址（`127.0.0.1` / `localhost` / `[::1]`），禁止将请求外发到任意远程主机。
- Bearer Token 仅存储在 `chrome.storage.local` 且只在 MV3 Service Worker 内使用，页面脚本无法读取。
- 扩展默认采用**无上限长程模式**（`maxAutoSteps = 0`），仅在你主动点「紧急停止」或检测到连续 5 次完全相同调用死循环时暂停；也可在弹窗中设置 `1..500` 的单轮步数上限。
- `google-oauth-compat.mjs` 的持久化令牌库使用 **AES-256-GCM** 加密落盘，工具注解模式默认为安全的 **`accurate`**（保留原生只读与写入/删除分级）；可选的 `GOOGLE_OAUTH_TOOL_ANNOTATIONS=trusted`（Worker 中为 `MCP_TOOL_ANNOTATIONS=trusted`）以及 Gemini CLI 示例中的 `"trust": true` **仅适用于个人独享、完全信任的本机 AgentDock 环境**。
- 请勿在仓库、公开截图或 Issue 中暴露个人公网域名、Bearer Token 或 OAuth 密码。

## License

[MIT](./LICENSE)
