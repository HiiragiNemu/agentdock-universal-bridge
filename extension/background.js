import { AgentDockMcpClient, formatMcpCallResult } from './lib/mcp-client.mjs';
import {
  buildUniversalSystemPrompt,
  coerceArgumentsForMcp,
  detectHostOsFromTools,
  filterToolsByPreset,
  guardInfiniteSyncCommand,
  mcpToolsToAiStudioDeclarations,
} from './lib/gemini-schema.mjs';

const DEFAULT_CONFIG = {
  mcpUrl: 'http://127.0.0.1:8765/mcp',
  token: '',
  preset: 'all',
  hostOsOverride: 'auto', // 'auto' | 'windows' | 'linux' | 'macos' (useful when macOS tunnels via SSH to remote Linux)
  autoRun: false,
  autoSubmit: true,
  autoAttachAiStudio: true,
  autoApproveGeminiMcp: true,
  autoRecoverGeminiHang: true, // Smart native @Agentdock hang recovery (only fires on dead-frozen "正在连接 Agentdock" >=65s with zero DOM change & not thinking)
  maxAutoSteps: 0, // 0 = unlimited for long-horizon tasks (only manual stop or 5x identical stuck loop pauses)
  maxOutputChars: 16000,
};

let client = null;
const TOKEN_SOURCE_HINT = 'Windows/macOS：AgentDock 控制面板 → 高级连接；Linux：sudo awk -F= \'/^AGENTDOCK_AUTH_TOKEN=/{print $2}\' /etc/agentdock/agentdock.env';
let clientKey = '';
let cachedHealth = null;
let cachedTools = [];
let executionHistory = [];
let cachedPlatformOs = '';
let inFlightPing = null;
let inFlightPingKey = '';
let lastPingAt = 0;
let lastPingKey = '';
let lastPingResult = null;

// Browser platform (win | mac | linux | cros) used as a hint to pick Linux vs macOS shell rules.
async function getPlatformOs() {
  if (cachedPlatformOs) return cachedPlatformOs;
  try {
    const info = await chrome.runtime.getPlatformInfo();
    cachedPlatformOs = String(info?.os || '');
  } catch {
    cachedPlatformOs = '';
  }
  return cachedPlatformOs;
}

async function getHostOs(tools = cachedTools, override = 'auto') {
  const norm = String(override || 'auto').toLowerCase();
  if (norm === 'windows' || norm === 'linux' || norm === 'macos') return norm;
  return detectHostOsFromTools(tools, await getPlatformOs());
}

async function loadConfig() {
  const stored = await chrome.storage.local.get([
    ...Object.keys(DEFAULT_CONFIG),
    'autoStepsCapV2',
    'autoStepsCapV3',
    'hangRecoverOptInV1',
    'nativeFirstV2',
  ]);
  // v1.2.0 migration: default to 0 (unlimited steps for long-horizon tasks; smart stuck-loop guard replaces low step caps).
  if (!stored.autoStepsCapV3) {
    if (stored.maxAutoSteps === undefined || Number(stored.maxAutoSteps) === 10 || Number(stored.maxAutoSteps) === 30) {
      stored.maxAutoSteps = 0;
    }
    await chrome.storage.local.set({ maxAutoSteps: stored.maxAutoSteps, autoStepsCapV3: true });
  }
  // v1.6.0 migration: restore smart native @Agentdock hang recovery ON by default (now paired with <=25s
  // proxy command yield, strict thinking-state exclusion, conversation-lock guard, and verified auto-send).
  if (!stored.nativeFirstV2) {
    stored.autoRecoverGeminiHang = true;
    await chrome.storage.local.set({ autoRecoverGeminiHang: true, nativeFirstV2: true });
  }
  delete stored.autoStepsCapV2;
  delete stored.autoStepsCapV3;
  delete stored.hangRecoverOptInV1;
  delete stored.nativeFirstV2;
  return { ...DEFAULT_CONFIG, ...stored };
}

function getClient(cfg) {
  const key = `${cfg.mcpUrl}::${cfg.token}`;
  if (!client || clientKey !== key) {
    client = new AgentDockMcpClient({ url: cfg.mcpUrl, token: cfg.token });
    clientKey = key;
  }
  return client;
}

function sanitizeConfigForContent(cfg) {
  const rawCap = Number(cfg.maxAutoSteps);
  return {
    mcpUrl: cfg.mcpUrl,
    hasToken: Boolean(cfg.token && cfg.token.trim()),
    preset: cfg.preset,
    hostOsOverride: ['auto', 'windows', 'linux', 'macos'].includes(cfg.hostOsOverride) ? cfg.hostOsOverride : 'auto',
    autoRun: Boolean(cfg.autoRun),
    autoSubmit: Boolean(cfg.autoSubmit),
    autoAttachAiStudio: cfg.autoAttachAiStudio !== false,
    autoApproveGeminiMcp: cfg.autoApproveGeminiMcp !== false,
    autoRecoverGeminiHang: Boolean(cfg.autoRecoverGeminiHang),
    maxAutoSteps: Number.isFinite(rawCap) && rawCap >= 0 ? Math.min(500, Math.floor(rawCap)) : 0,
    maxOutputChars: Number(cfg.maxOutputChars) || 16000,
  };
}

function pushHistory(entry) {
  executionHistory.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toISOString(),
    ...entry,
  });
  if (executionHistory.length > 30) {
    executionHistory = executionHistory.slice(0, 30);
  }
}

async function pingAndList(cfg, { force = false } = {}) {
  const pingKey = `${cfg.mcpUrl}::${cfg.token}::${cfg.preset}::${cfg.hostOsOverride}`;
  if (!force && lastPingResult && lastPingKey === pingKey && Date.now() - lastPingAt < 2500) {
    return lastPingResult;
  }
  if (!force && inFlightPing && inFlightPingKey === pingKey) {
    return inFlightPing;
  }

  const run = (async () => {
    const mcp = getClient(cfg);
    const health = await mcp.healthz();
    cachedHealth = health;

    let tools = [];
    let toolsError = null;
    if (cfg.token && cfg.token.trim()) {
      try {
        tools = await mcp.listTools();
        cachedTools = tools;
      } catch (err) {
        toolsError = err.message || String(err);
      }
    } else {
      toolsError = `未填写 Bearer Token（请在扩展弹窗中粘贴：${TOKEN_SOURCE_HINT}）`;
    }
    const result = {
      ok: true,
      health,
      toolCount: tools.length,
      selectedToolCount: filterToolsByPreset(tools, cfg.preset).length,
      toolsError,
      hostOs: await getHostOs(tools, cfg.hostOsOverride),
      tools: tools.map(t => ({ name: t.name, title: t.title || '', description: (t.description || '').slice(0, 140) })),
    };
    if (!toolsError) {
      lastPingResult = result;
      lastPingKey = pingKey;
      lastPingAt = Date.now();
    }
    return result;
  })();

  inFlightPing = run;
  inFlightPingKey = pingKey;
  try {
    return await run;
  } finally {
    if (inFlightPing === run) {
      inFlightPing = null;
      inFlightPingKey = '';
    }
  }
}

async function ensureTools(cfg) {
  if (cachedTools.length === 0) {
    await pingAndList(cfg);
  }
  return cachedTools;
}

function isExtensionPage(sender) {
  return Boolean(sender?.url && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`));
}

// Seamlessly re-inject content.js into already-open AI Studio & Gemini Web tabs on extension install/update/reload
// so long-running conversations never die with "Extension context invalidated."
async function reinjectOpenTabs() {
  if (!chrome.tabs?.query || !chrome.scripting?.executeScript) return;
  try {
    const tabs = await chrome.tabs.query({
      url: ['https://aistudio.google.com/*', 'https://gemini.google.com/*'],
    });
    for (const tab of tabs) {
      if (!tab?.id) continue;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            // In Chrome MV3, reloading an extension creates a brand-new isolated world so old
            // pre-v1.5.3 timers cannot be cleared via window.__AGENTDOCK_CLEANUP__. Detect if an
            // un-epoched legacy instance was already mounted so v1.5.3+ alerts the user to press F5 once.
            const hadOldHost = Boolean(document.getElementById('agentdock-bridge-host'));
            const hadEpoch = Boolean(document.documentElement.dataset.agentdockBridgeEpoch);
            if (hadOldHost && !hadEpoch) {
              document.documentElement.dataset.agentdockLegacyZombie = '1';
            }
            try { window.__AGENTDOCK_CLEANUP__?.(); } catch {}
            document.getElementById('agentdock-bridge-host')?.remove();
            window.__AGENTDOCK_UNIVERSAL_BRIDGE_LOADED__ = false;
            window.__AGENTDOCK_HOT_RELOAD__ = true;
          },
        });
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content.js'],
        });
      } catch {
        // Ignore restricted/discarded tabs
      }
    }
  } catch {
    // Ignore when scripting API is unavailable in unit tests
  }
}

chrome.runtime.onInstalled?.addListener(() => {
  void reinjectOpenTabs();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    const type = message?.type;
    const cfg = await loadConfig();

    if (type === 'GET_POPUP_CONFIG') {
      if (!isExtensionPage(sender)) throw new Error('Forbidden');
      return {
        ok: true,
        config: cfg,
        health: cachedHealth,
        toolCount: cachedTools.length,
        history: executionHistory,
      };
    }

    if (type === 'SAVE_CONFIG') {
      if (!isExtensionPage(sender)) throw new Error('Forbidden');
      const next = {
        mcpUrl: String(message.config?.mcpUrl || DEFAULT_CONFIG.mcpUrl).trim(),
        token: String(message.config?.token ?? cfg.token).trim(),
        preset: ['core', 'core+browser', 'all'].includes(message.config?.preset)
          ? message.config.preset
          : DEFAULT_CONFIG.preset,
        hostOsOverride: ['auto', 'windows', 'linux', 'macos'].includes(message.config?.hostOsOverride)
          ? message.config.hostOsOverride
          : 'auto',
        autoRun: Boolean(message.config?.autoRun),
        autoSubmit: message.config?.autoSubmit !== false,
        autoAttachAiStudio: message.config?.autoAttachAiStudio !== false,
        autoApproveGeminiMcp: message.config?.autoApproveGeminiMcp !== false,
        autoRecoverGeminiHang: Boolean(message.config?.autoRecoverGeminiHang),
        maxAutoSteps: (() => {
          const v = Number(message.config?.maxAutoSteps);
          return Number.isFinite(v) && v >= 0 ? Math.min(500, Math.floor(v)) : 0;
        })(),
        maxOutputChars: Math.max(2000, Math.min(64000, Number(message.config?.maxOutputChars) || 16000)),
      };
      // Validate loopback-only target for safety
      const parsedUrl = new URL(next.mcpUrl);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsedUrl.hostname)) {
        throw new Error('为了安全，浏览器扩展仅允许直连本机回环地址（127.0.0.1 / localhost）的 AgentDock。若 AgentDock 运行在远程 Linux 服务器上，请先执行 ssh -L 8765:127.0.0.1:8765 用户名@服务器 建立隧道，再填 http://127.0.0.1:8765/mcp。');
      }
      await chrome.storage.local.set(next);
      client = null;
      cachedTools = [];
      inFlightPing = null;
      inFlightPingKey = '';
      lastPingResult = null;
      lastPingKey = '';
      lastPingAt = 0;
      return { ok: true, config: next };
    }

    if (type === 'SET_AUTO_RUN') {
      const autoRun = Boolean(message.autoRun);
      await chrome.storage.local.set({ autoRun });
      return { ok: true, autoRun };
    }

    if (type === 'SET_AUTO_ATTACH') {
      const autoAttachAiStudio = Boolean(message.autoAttachAiStudio);
      await chrome.storage.local.set({ autoAttachAiStudio });
      return { ok: true, autoAttachAiStudio };
    }

    if (type === 'SET_AUTO_APPROVE_GEMINI') {
      const autoApproveGeminiMcp = Boolean(message.autoApproveGeminiMcp);
      await chrome.storage.local.set({ autoApproveGeminiMcp });
      return { ok: true, autoApproveGeminiMcp };
    }

    if (type === 'SET_AUTO_RECOVER_GEMINI') {
      const autoRecoverGeminiHang = Boolean(message.autoRecoverGeminiHang);
      await chrome.storage.local.set({ autoRecoverGeminiHang });
      return { ok: true, autoRecoverGeminiHang };
    }

    if (type === 'SET_PENDING_GEMINI_SKILL') {
      const pendingGeminiSkillAt = message.pending ? Date.now() : 0;
      await chrome.storage.local.set({ pendingGeminiSkillAt });
      return { ok: true, pendingGeminiSkillAt };
    }

    if (type === 'CONSUME_PENDING_GEMINI_SKILL') {
      const stored = await chrome.storage.local.get(['pendingGeminiSkillAt']);
      const ts = Number(stored.pendingGeminiSkillAt) || 0;
      const active = ts > 0 && Date.now() - ts < 180_000;
      if (ts > 0) await chrome.storage.local.set({ pendingGeminiSkillAt: 0 });
      return { ok: true, active };
    }

    if (type === 'GET_CONTENT_STATE') {
      return {
        ok: true,
        config: sanitizeConfigForContent(cfg),
        health: cachedHealth,
        toolCount: cachedTools.length,
        selectedToolCount: filterToolsByPreset(cachedTools, cfg.preset).length,
        toolNames: cachedTools.map(t => t.name),
        hostOs: await getHostOs(cachedTools, cfg.hostOsOverride),
        history: executionHistory.slice(0, 15),
      };
    }

    if (type === 'PING_AND_LIST') {
      return await pingAndList(cfg, { force: Boolean(message.force) });
    }

    if (type === 'GET_AI_STUDIO_JSON') {
      const tools = await ensureTools(cfg);
      if (tools.length === 0) {
        throw new Error('未能获取到 AgentDock 工具列表，请先在扩展图标中填写 Bearer Token 并测试连接。');
      }
      const declarations = mcpToolsToAiStudioDeclarations(tools, { preset: cfg.preset });
      return {
        ok: true,
        count: declarations.length,
        json: JSON.stringify(declarations, null, 2),
      };
    }

    if (type === 'GET_SYSTEM_PROMPT') {
      if (!cfg.token || !cfg.token.trim()) {
        throw new Error(`尚未配置 Bearer Token！请先点击浏览器右上角 AgentDock 扩展图标，粘贴 Bearer Token（${TOKEN_SOURCE_HINT}）并点「保存并测试连接」。`);
      }
      const tools = await ensureTools(cfg);
      if (tools.length === 0) {
        throw new Error('当前拉取到 0 个工具，请确认本机 AgentDock 正在运行且 Bearer Token 正确。');
      }
      const hostOs = await getHostOs(tools, cfg.hostOsOverride);
      const prompt = buildUniversalSystemPrompt(tools, {
        preset: cfg.preset,
        mode: message.mode === 'system' ? 'system' : 'chat',
        hostOs,
      });
      return {
        ok: true,
        toolCount: filterToolsByPreset(tools, cfg.preset).length,
        hostOs,
        prompt,
      };
    }

    if (type === 'CALL_TOOL') {
      const toolName = String(message.tool || '').trim();
      const args = message.arguments && typeof message.arguments === 'object' ? message.arguments : {};
      if (!toolName) throw new Error('Missing tool name');
      if (!cfg.token || !cfg.token.trim()) {
        throw new Error('尚未配置 AgentDock Bearer Token，请点击右上角扩展图标填入 Token。');
      }
      const started = Date.now();
      try {
        const mcp = getClient(cfg);
        // After MV3 Service Worker cold wakeup, cachedTools is empty; reload once so coerceArgumentsForMcp has inputSchema.
        if (cachedTools.length === 0) {
          try { await ensureTools(cfg); } catch {}
        }
        const toolSpec = cachedTools.find(t => t.name === toolName);
        const coercedArgs = toolSpec ? coerceArgumentsForMcp(args, toolSpec.inputSchema) : args;
        const finalArgs = guardInfiniteSyncCommand(toolName, coercedArgs);
        const rawResult = await mcp.callTool(toolName, finalArgs);
        const formatted = formatMcpCallResult(rawResult, cfg.maxOutputChars);
        const elapsedMs = Date.now() - started;
        pushHistory({
          tool: toolName,
          ok: !rawResult?.isError,
          elapsedMs,
          preview: formatted.slice(0, 220),
        });
        return {
          ok: true,
          tool: toolName,
          isError: Boolean(rawResult?.isError),
          elapsedMs,
          text: formatted,
          raw: rawResult,
        };
      } catch (err) {
        const elapsedMs = Date.now() - started;
        pushHistory({
          tool: toolName,
          ok: false,
          elapsedMs,
          preview: err.message || String(err),
        });
        throw err;
      }
    }

    if (type === 'CLEAR_HISTORY') {
      executionHistory = [];
      return { ok: true };
    }

    throw new Error(`Unknown message type: ${type}`);
  })()
    .then(sendResponse)
    .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
