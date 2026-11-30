# AgentDock Universal Bridge

一套**无 Docker、无 Linux 隔离壳、直接操控原生 Windows/macOS/Linux 宿主机**的通用本地控制桥接方案，基于你本机运行的原生 [**AgentDock v1.2.0**](https://github.com/uvwt/agentdock)，同时打通：

- **ChatGPT 网页版**（原生远程 MCP 插件）
- **Gemini 网页版 & Gemini 桌面客户端**（原生远程 MCP + 浏览器扩展免隔离兜底）
- **Google AI Studio（如 Gemini 4 Neon）**（Chrome MV3 扩展直连本机 AgentDock，支持原生 Function Calling 自动执行与通用工具协议循环）

---

## 为什么不需要 Docker / LoomWard 隔离壳？

- `CyberNova2333/loomward` 默认把命令和文件关进一次性 Linux Docker 容器（显示 `2 CPUs / 2 GiB` 资源配额、只挂载单一工作区、每次命令人工审批），定位偏强隔离审计。
- 如果你的目标是**像本地 Antigravity 一样直接操控本机文件、终端命令、Git、浏览器（CDP）、Skill 和动态 MCP**，最直接的引擎就是原生 **AgentDock v1.2.0**（`http://127.0.0.1:8765/mcp`）。
- 本仓库不做重复造轮子，而是围绕原生 `AgentDock` 提供两块轻量组件：
  1. **`extension/`（Chrome Manifest V3 扩展）**：专为没有原生 MCP 入口的 **Google AI Studio (`aistudio.google.com`)** 以及未开放 `/devmode` 地区的 **Gemini 网页版 (`gemini.google.com`)** 设计，后台 Service Worker 直接走 `http://127.0.0.1:8765/mcp`（绕过页面 CORS，无需额外部署代理），将网页聊天窗口直接变成实时操控本机的 Agent！
  2. **`gateway/`（可选 · 零 Docker Cloudflare Worker 网关）**：为需要公网 HTTPS 原生 MCP 接入的 **ChatGPT + Gemini Web (`gemini.google.com/devmode`)** 提供完整 OAuth 2.1 + PKCE + DCR + **持久刷新令牌 & 60 秒在途 Access Token 宽限**（针对 Gemini Web 高频并发刷新导致旧版 AgentDock 掉授权的问题，见 `uvwt/agentdock#272`）+ Gemini Schema 自动清洗，并直连本机 `127.0.0.1:8765/mcp`（**零 Docker**）。

---

## 快速上手

### 1. Google AI Studio & Gemini 网页版：加载 Chrome 扩展（30 秒搞定）

1. 确保本机 `AgentDock v1.2.0` 正在运行（访问 `http://127.0.0.1:8765/healthz` 返回 `{"ok":true,"version":"1.2.0"}`）。
2. 在 Chrome 打开 `chrome://extensions/` → 右上角开启 **开发者模式** → 点击 **加载已解压的扩展程序** → 选择本仓库的 `extension/` 目录。
3. 点击 Chrome 右上角 **AgentDock Universal Bridge** 扩展图标：
   - MCP 地址保持 `http://127.0.0.1:8765/mcp`
   - 粘贴 **AgentDock Windows 控制面板** 中的 **Bearer Token**（仅保存在本机 `chrome.storage.local`，不会外传，且页面 JS 无法读取）
   - 点击 **保存并测试连接**，看到绿色 `v1.2.0 · XX 工具` 即成功。
4. 打开 **Google AI Studio (`https://aistudio.google.com`)** 或 **Gemini (`https://gemini.google.com`)**，右下角会出现 **`AgentDock`** 悬浮面板：
   - **方式 A（推荐，AI Studio 和 Gemini 网页版通用）**：点 **「📋 注入控制提示词」** 发送，之后直接让模型干活（如「查看我的桌面目录并运行 `git status`」）。当模型输出 ```` ```agentdock-tool ... ``` ```` 代码块时，点击 **「执行并回传结果」**（或勾选 **自动执行循环** 实现全自动多步操作，自带步数上限与紧急停止按钮）。
   - **方式 B（AI Studio 原生 Function Calling）**：点击 **「🧩 复制函数 JSON」** → 在 AI Studio 右侧打开 **Function calling → Edit** 粘贴保存；模型触发 Function Call 时，扩展会自动检测并支持一键/自动执行本机 AgentDock 工具并回填 `Function response`。

### 2. Gemini 网页版原生 MCP（`gemini.google.com/devmode`）

如果你的个人 Google 账号已开放 Connected Apps / Developer Mode（开启活动记录、支持地区）：
1. 访问 `https://gemini.google.com/devmode`（或设置 → Connected Apps / Gemini Apps Developer Mode）。
2. 点击 **+ Create new** → 填入你现有的 AgentDock 公网地址 `https://<your-agentdock-domain>/mcp`。
3. 跳转授权页后输入你的 AgentDock OAuth 密码即可直接原生调用本机全部 Windows 工具（**无需 Docker**）。
4. 若在高频对话中遇到反复要求重新授权（Gemini Web 并发刷新竞态，`uvwt/agentdock#272`），可升级至包含 PR `#275` 的下一个 AgentDock 正式版，或部署本仓库 `gateway/` 零 Docker 持久刷新网关。

### 3. ChatGPT 网页版

AgentDock 升级到 `v1.2.0` 后，在 ChatGPT 的 **设置 → 插件 → AgentDock 本机** 中点击 **刷新**，然后**新开一个对话**即可加载精简后的 `v1.2.0` 工具 Schema。

---

## 本地测试

```bash
npm test
```

## 安全说明

- 扩展后台严格限制仅可直连回环地址（`127.0.0.1` / `localhost` / `[::1]`）。
- Bearer Token 仅存储于 `chrome.storage.local` 且仅在 Service Worker 内使用，内容脚本（网页环境）无法读取 Token。
- 默认关闭自动执行循环（`autoRun: false`），确认流程无误后可在悬浮面板按需开启，并随时通过「紧急停止」中止。
- 请勿在仓库、公开截图或 Issue 中暴露真实域名、Bearer Token 或 OAuth 密码。
