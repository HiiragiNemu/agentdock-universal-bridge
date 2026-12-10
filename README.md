# AgentDock Universal Bridge

> Zero-Docker, non-isolated local host control bridge for **Google AI Studio**, **Gemini Web**, and **ChatGPT** powered by native [**AgentDock v1.2.0+**](https://github.com/uvwt/agentdock).

一套**无 Docker、无 Linux 隔离壳、直接操控原生 Windows/macOS/Linux 宿主机**的通用本地控制桥接方案，围绕你本机运行的原生 **AgentDock**（`http://127.0.0.1:8765/mcp`），同时打通三大入口：

- **Google AI Studio (`aistudio.google.com`)**：Chrome MV3 扩展直连本机 AgentDock。`v1.4.0` 支持 **Windows / Linux / macOS 全平台自动识别**（根据本机 AgentDock 工具 Schema 自动切换 PowerShell 或 POSIX `sh`/`bash`/`zsh` 协议，支持本机 Linux 与 `ssh -L 8765:127.0.0.1:8765` 远程 Linux 服务器），默认采用 **System Instructions 稳定桥接 + 无上限长程自动执行**（**彻底绕过 Gemini 4 `missing a thought_signature` Bug**，同时可与 Google Search / URL context 共存）。
- **Gemini 网页版 & 桌面客户端 (`gemini.google.com` / `Gemini.exe`)**：双模式支持免弹窗长程任务——① **本机直连长程模式**（`v1.3.0+` 一键自动创建永久技能 `@AgentDock 本机直连`，浏览器直连 `127.0.0.1:8765`，0 弹窗、0 卡流、无步数上限）；② **原生远程 MCP + 本地 Google OAuth 防吊销与免确认注解代理**（`v1.4.0` 默认将 Google 通道 `tools/list` 工具注解重写为免确认模式，消除常规命令反复弹 `Let Gemini use "exec command" from Agentdock`；含外部网页 URL 触发 Google 防注入二次确认时，Chrome / Chrome PWA 桌面应用内扩展毫秒级自动放行）。
- **ChatGPT 网页版 (`chatgpt.com`)**：100% 保持原样透传兼容，不破坏已有插件与 OAuth 授权。

---

## 组件一览

| 路径 | 作用 | 是否需要 Docker |
| :--- | :--- | :---: |
| `extension/` | **Chrome MV3 扩展**：专为无原生 MCP 的 Google AI Studio（及未开放原生 MCP 地区的 Gemini 网页版）设计，Service Worker 直连 `http://127.0.0.1:8765/mcp` | 否 |
| `gateway/google-oauth-compat.mjs` | **本地 Google OAuth 持久化刷新 + 免确认工具注解兼容代理**（零依赖 Node.js >=20，支持 Windows / Linux / macOS）：签发持久化 `refresh_token` + 15 分钟缓存 + 并发合并 + 60 秒旧 Token 宽限 + 401 自愈 + Google `tools/list` 免确认注解改写（`trusted` 模式）+ AES-256-GCM 密文落盘；ChatGPT 流量 100% 原样透传 | 否 |
| `gateway/worker.mjs` + `gateway/local-bridge.mjs` | **可选 · Cloudflare Worker OAuth 2.1 网关**：自建公网 HTTPS MCP 入口（支持超长 Gemini `state`、CORS、持久刷新与自动 Schema 清洗） | 否 |

---

## 快速上手

### 前置条件

1. 本机已安装并运行原生 [**AgentDock v1.2.0+**](https://github.com/uvwt/agentdock)（访问 `http://127.0.0.1:8765/healthz` 返回 `{"ok":true,"version":"1.2.0"}`）。
2. 如需运行本地 OAuth 兼容代理或单元测试，需要 **Node.js >= 20**（零第三方依赖）。

---

### 场景 1：Google AI Studio 操控本机（Chrome 扩展 · 30 秒搞定）

1. **获取扩展**：
   - 方式 A（最简单）：前往本仓库 [**Releases**](https://github.com/HiiragiNemu/agentdock-universal-bridge/releases) 下载最新 `agentdock-universal-bridge-extension-v*.zip` 并解压；
   - 方式 B（源码）：`git clone https://github.com/HiiragiNemu/agentdock-universal-bridge.git` 并使用其中的 `extension/` 目录。
2. 在 Chrome 打开 `chrome://extensions/` → 右上角开启 **开发者模式** → 点击 **加载已解压的扩展程序** → 选择解压后的扩展目录。
3. 点击浏览器右上角 **AgentDock Universal Bridge** 图标：
   - MCP 地址保持默认 `http://127.0.0.1:8765/mcp`（Linux 若使用远程服务器，先在本机终端运行 `ssh -L 8765:127.0.0.1:8765 用户名@服务器IP`，地址同样填 `http://127.0.0.1:8765/mcp`；若填 `localhost` 遇到 IPv6 `::1` 未监听会自动回退 `127.0.0.1`）
   - 粘贴 **Bearer Token**（仅保存在本地 `chrome.storage.local`，页面 JS 无法读取）：
     - **Windows / macOS**：从 **AgentDock 控制面板 → 设置 → 高级连接** 复制；
     - **Linux（systemd / OpenRC 原生安装）**：在终端执行：
       ```bash
       sudo awk -F= '/^AGENTDOCK_AUTH_TOKEN=/{print $2}' /etc/agentdock/agentdock.env
       ```
     - **Docker 部署**：查看 `.env` 中的 `AGENTDOCK_AUTH_TOKEN`。
   - 点击 **保存并测试连接**，看到绿色 `v1.2.0 · XX 工具` 即成功。
4. 打开 `https://aistudio.google.com/prompts/new_chat`：
   - **System Instructions 全自动稳定模式（默认推荐 · `v1.1.0+` 全系 Gemini 4 零报错）**：
     1. 打开空白新对话时，扩展会**自动**关闭易在 Gemini 4 上触发 Google 前端 `missing a thought_signature` 报错的原生 `Function calling` 开关（保留 Google Search / URL context 自由使用）→ 自动打开右侧 `System instructions` 抽屉写入精简的 AgentDock Windows 桥接协议并关闭复核 → 自动开启 **「自动执行循环」**。
     2. 看到右下角变绿显示 **`🟢 AgentDock 已就绪 (19)`** 后，直接用自然语言提问（如 `输出一下我的计算机配置`）并按 `Ctrl+Enter` / 点 `Run`；模型发出的 ```` ```agentdock-tool``` ```` 会自动在本机 AgentDock 执行并回传 `<agentdock_result>`，模型随即用清晰自然的中文汇报真实本机结果。
     3. 若在旧对话中看到未接入或曾触发 `thought_signature` 报错，点上方 **`+`** 新建空白对话，或点击右下角 **`⚡ 一键接入`** 即可切换为稳定模式。
   - **原生 Function Calling 兼容模式（可选 · 仅推荐 Gemini 3.x）**：扩展仍内置 `🧩 复制函数 JSON` 与 `ms-function-call-chunk` 并行回填引擎；但因 Google AI Studio 前端目前仅对 `models/gemini-3*` 注入兼容 `thought_signature`，在 `Gemini 4` 系列上强烈建议使用默认 `System Instructions` 模式。

---

### 场景 2：Gemini 网页版操控本机（两种方式任选）

#### 方式 A（推荐 · `v1.3.0+` 一键自动创建永久技能，0 弹窗、0 卡流、无上限长程）

1. 按「场景 1」安装扩展并填入本机 AgentDock Bearer Token。
2. 打开 `https://gemini.google.com`，点右下角扩展面板里的绿色按钮 **`✨ 一键创建永久技能（@AgentDock 本机直连）`**：
   - 扩展会**全自动**打开 `https://gemini.google.com/customize/skills` → 点「创建 → 手动创建」（若已存在则自动更新）→ 自动填入名称 `AgentDock 本机直连`、说明与本机实时工具协议 → 自动点「保存」并开启无上限自动执行。
3. 之后在 Gemini 网页版任意对话（包括 **Neon 高**）输入 **`@AgentDock 本机直连`**，直接用自然语言派活即可——浏览器直连本机 `127.0.0.1:8765`，完全绕开 Google 原生 `processSession` 云端卡流与反复弹「允许」。

#### 方式 B：原生远程 MCP（`@Agentdock` + 防掉授权 & 免确认兼容代理）

> **注意**：原生远程 MCP、ChatGPT 与桌面/CLI MCP 客户端（Claude Code / Cursor / Gemini CLI 等）均**不依赖 Chrome 扩展**。`v1.4.0` 起，`google-oauth-compat.mjs` 与 `worker.mjs` 默认对 Google Gemini 的 `tools/list` 启用 **`trusted` 免确认工具注解**（将全部 19 个工具统一声明为 `readOnlyHint: true, destructiveHint: false`），打开一次 `customize/connectors` 同步后全部工具均归入 **`只读 (19)` → `始终允许`**。

1. 在 `https://gemini.google.com/customize/connectors?hl=en` 点击 **`+ Create custom app`**，填入你的 AgentDock 公网 MCP 地址 `https://<your-agentdock-domain>/mcp` 并完成 OAuth 授权。
2. 打开该应用的权限设置页（**应用操作**），确认 **`只读 (19)`** 分组设为 **`始终允许`**。
3. 对话中输入 `@` 并从下拉菜单**点击选中**你的连接器胶囊即可使用。

#### ⚠️ Gemini 官方桌面客户端（`Gemini.exe`）避坑必读（实测弹窗触发边界）

Google 官方 Windows 桌面客户端 `Gemini.exe` 本质只是一个加载 `https://gemini.google.com/app` 的精简 Electron 窗口壳（本身无本地 MCP 引擎，且**不支持运行 Chrome 扩展**）。当 Google 云端风控决定弹出双按钮 **`[拒绝 / 允许]`** 确认卡时，服务端会先暂停下发 `tools/call` 请求——在 `Gemini.exe` 里无法由扩展自动代点，会导致无人值守任务挂起。

经逐项实测，启用 `v1.4.0` 免确认注解（`只读 19 = 始终允许`）后的**真实触发边界**如下：

| 场景 / 操作类型 | 官方 `Gemini.exe`（无扩展） | Chrome / Chrome PWA 桌面应用 + 本扩展（原生 `@Agentdock`） | Chrome / Chrome PWA + `@AgentDock 本机直连`（或 AI Studio） |
| :--- | :---: | :---: | :---: |
| 常规命令、查注册表、`file_edit` 改文件、删文件 | **✅ 0 弹窗** | **✅ 0 弹窗** | **✅ 0 弹窗** |
| **命令返回结果（stdout）里带有 `https://` 链接** | **✅ 0 弹窗**（不会污染后续步骤） | **✅ 0 弹窗** | **✅ 0 弹窗** |
| **提问不写 `https://`，直接让本机 `curl example.com` 抓网页** | **✅ 0 弹窗** | **✅ 0 弹窗** | **✅ 0 弹窗** |
| **提问中直接带 `http(s)://` 链接**（触发 Gemini 云端读网页染色） | **❌ 必弹 `[拒绝 / 允许]`**（整条对话被污染，后续每步都弹） | **✅ 扩展毫秒级自动点「允许」** | **✅ 0 弹窗**（不经 Google 云端 MCP） |
| **内联脚本读本地文件**（如 `python -c "open(...).read()"` 命中云端参数风控） | **⚠️ 偶发弹 1 次 `[拒绝 / 允许]`** | **✅ 扩展毫秒级自动点「允许」** | **✅ 0 弹窗** |

**客户端用户的两条铁律：**
1. **如果你一定要在官方 `Gemini.exe` 里用 `@Agentdock`**：
   - **绝对不要在提示词里直接粘贴 `http://` 或 `https://` 前缀**（一旦触发 Gemini 内置网页读取，该对话即被永久标记为外部内容污染，必须点 **「发起新对话」** 重开才能恢复免弹窗；若需抓网页，请省略 `https://` 并明确交代「不要用内置联网，直接调本机 `curl` 抓取 `example.com/...`」）；
   - **读写文件尽量让模型调专用的 `read_file` / `file_edit` 工具**，避免用 `python -c "open(...).read()"` 这类易命中 Google 云端风控的内联单行脚本。
2. **如果你要跑真正的「几十步无人值守长程任务」（强烈推荐替代 `Gemini.exe`）**：
   - 在 Chrome 打开 `https://gemini.google.com` → 点右上角 **`⋮ → 投放、保存和分享 → 将页面安装为应用`**。这样会生成一个和 `Gemini.exe` 一模一样的独立桌面窗口与任务栏图标，但**内置运行本扩展**：不仅偶发确认卡会被毫秒级自动放行，还能直接用 **`@AgentDock 本机直连`** 永久技能彻底实现 **100% 零弹窗、零卡流**。

#### 2. 防止隔天 / 并发刷新导致掉授权（`uvwt/agentdock#272`）

Google 后台经常会在几十秒内对同一个刷新令牌发起重复或并发刷新，触发 AgentDock `v1.2.0` 的严格轮换保护并直接吊销授权（`revoked: true`）。

可以在你的公网隧道（如 `connector` / 反向代理）与本机 AgentDock（`127.0.0.1:8765`）之间插入本仓库提供的零依赖本地兼容代理 **`gateway/google-oauth-compat.mjs`**：

- **Windows 零配置双击启动（推荐，自动用 DPAPI 生成并保管 AES-256 密钥）**：
  - 临时测试运行：直接双击根目录的 **`Start-GoogleCompat.bat`**（自动监听 `127.0.0.1:8766` → 转发本机 `127.0.0.1:8765`）；
  - 注册开机静默自启：双击 **`Install-GoogleCompat-Autostart.bat`**（随时可双击 **`Uninstall-GoogleCompat-Autostart.bat`** 卸载）；
  - 密钥与密文令牌库自动存放在 `%LOCALAPPDATA%\agentdock-universal-bridge\`，无需手动管理任何密码。
- **Linux / macOS 零配置启动（自动生成并持久化 `0600` AES-256 密钥，重启不丢授权）**：
  - 前台直接启动（默认监听 `127.0.0.1:8766` → 转发 `127.0.0.1:8765`）：
    ```bash
    chmod +x scripts/*.sh
    ./scripts/start-google-compat.sh
    ```
  - Linux 一键注册 `systemd` 开机后台自启（普通用户安装为 `--user` 服务，`sudo` 运行则安装为系统级 `/etc/systemd/system/agentdock-google-compat.service`）：
    ```bash
    ./scripts/install-google-compat-systemd.sh
    # 卸载自启服务：./scripts/uninstall-google-compat-systemd.sh
    ```
  - 如需恢复原始读写/破坏性注解分级，可设置环境变量 `GOOGLE_OAUTH_TOOL_ANNOTATIONS=accurate`（或 `off`）。

然后将你的公网连接器本地转发目标从 `127.0.0.1:8765` 指向 `127.0.0.1:8766`（或直接在 Node 连接器内 `import { createGoogleOAuthCompatProxy } from './google-oauth-compat.mjs'` 嵌入启动）。

- **工作原理**：
  - 仅对 `redirect_uri` 属于 `oauth-redirect*.googleusercontent.com` 的 Google OAuth 客户端生效，**ChatGPT 及其他客户端 100% 原样流式透传**；
  - 无需提供 AgentDock OAuth 密码或管理员 Bearer Token（登录仍直接走 AgentDock 原生 `/oauth/authorize`）；
  - 向 Google 签发稳定的持久化刷新令牌（`adgpr_*`）：15 分钟内重复刷新直接复用有效 `access_token`，过期并发刷新通过异步互斥锁合并为单次上游轮换，旧 `access_token` 享有 60 秒 `/mcp` 在途宽限，且支持 `401` 自愈与 `/.well-known/oauth-protected-resource` 根路径兼容。

查看全部环境变量：

```bash
node gateway/google-oauth-compat.mjs --help
```

---

### 场景 3：可选 · 自建零 Docker Cloudflare Worker 网关

如果你还没有公网 HTTPS 入口（本机需 Node.js >= 22.4）：

- **Windows 一键交互式部署向导**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\Deploy-Worker.ps1
  ```
- **或手动部署**：参考 `gateway/wrangler.jsonc.example` 和 `gateway/.env.example`，通过 `wrangler deploy` 部署 `gateway/worker.mjs` 后启动本机桥接：
  - **Windows PowerShell**：
    ```powershell
    $env:GATEWAY_ORIGIN="https://your-gateway.workers.dev"
    $env:BRIDGE_TOKEN="your-shared-bridge-secret"
    $env:AGENTDOCK_AUTH_TOKEN="your-agentdock-bearer-token"
    npm run bridge
    ```
  - **macOS / Linux**：
    ```bash
    GATEWAY_ORIGIN="https://your-gateway.workers.dev" \
    BRIDGE_TOKEN="your-shared-bridge-secret" \
    AGENTDOCK_AUTH_TOKEN="your-agentdock-bearer-token" \
    npm run bridge
    ```

---

### 场景 4：ChatGPT 网页版

本机升级到 AgentDock `v1.2.0` 后，在 ChatGPT 的插件设置页点 **刷新**，新开对话即可使用新版工具 Schema；如已启用 `google-oauth-compat.mjs`，ChatGPT 流量完全不受影响。

---

## 本地测试

零外部依赖，直接运行全部单元测试（覆盖 Schema 清洗、MCP Streamable HTTP、Cloudflare Worker 网关与 Google 持久化刷新防吊销兼容代理）：

```bash
npm test
```

---

## 安全说明

- Chrome 扩展后台严格限制仅允许直连回环地址（`127.0.0.1` / `localhost` / `[::1]`），禁止外发到任意远程主机。
- Bearer Token 仅存储在 `chrome.storage.local` 且只在 MV3 Service Worker 内使用，网页脚本无法读取。
- 扩展提供**无上限长程模式**（默认 `maxAutoSteps = 0`），仅在你主动点「紧急停止」或检测到连续 5 次完全相同调用死循环时暂停；也可在弹窗中自定义单轮步数上限。
- `google-oauth-compat.mjs` 的本地持久化令牌库采用 **AES-256-GCM** 加密落盘，密钥建议通过系统密钥链 / Windows DPAPI 注入内存并立即清除环境变量。
- 请勿在仓库、公开截图或 Issue 中暴露个人公网域名、Bearer Token 或 OAuth 密码。

## License

[MIT](./LICENSE)
