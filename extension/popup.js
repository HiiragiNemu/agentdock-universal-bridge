const $ = id => document.getElementById(id);

function setStatus(text, kind = '') {
  const el = $('statusMsg');
  el.textContent = text;
  el.className = `status-msg ${kind}`.trim();
}

function setHeaderState(kind, badge) {
  $('statusDot').className = `dot ${kind}`.trim();
  $('versionBadge').textContent = badge;
}

async function sendBg(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (!res || !res.ok) {
    throw new Error(res?.error || '扩展后台未响应');
  }
  return res;
}

const OS_LABELS = { windows: 'Windows', linux: 'Linux', macos: 'macOS' };

async function refreshStatus(force = false) {
  try {
    setStatus('正在连接本机 AgentDock...', '');
    const res = await sendBg({ type: 'PING_AND_LIST', force });
    const ver = res.health?.version ? `v${res.health.version}` : '在线';
    const osLabel = OS_LABELS[res.hostOs] || '';
    if (res.toolsError) {
      setHeaderState('warn', `${ver} · 需令牌`);
      setStatus(`本机 AgentDock ${ver} 在线，但拉取工具失败：${res.toolsError}`, 'warn');
    } else {
      setHeaderState('ok', `${ver} · ${res.toolCount} 工具${osLabel ? ` · ${osLabel}` : ''}`);
      setStatus(`已连接 ${osLabel || '本机'} AgentDock ${ver}（共 ${res.toolCount} 个工具，当前预设启用 ${res.selectedToolCount} 个）`, 'ok');
    }
  } catch (err) {
    setHeaderState('err', '未连接');
    setStatus(`连接失败：${err.message}`, 'err');
  }
}

async function init() {
  try {
    const res = await sendBg({ type: 'GET_POPUP_CONFIG' });
    const c = res.config;
    $('mcpUrl').value = c.mcpUrl || 'http://127.0.0.1:8765/mcp';
    $('token').value = c.token || '';
    $('preset').value = c.preset || 'all';
    $('hostOsOverride').value = c.hostOsOverride || 'auto';
    $('maxAutoSteps').value = Number.isFinite(Number(c.maxAutoSteps)) ? Number(c.maxAutoSteps) : 0;
    $('autoRun').checked = Boolean(c.autoRun);
    $('autoSubmit').checked = c.autoSubmit !== false;
    $('autoAttachAiStudio').checked = c.autoAttachAiStudio !== false;
    $('autoApproveGeminiMcp').checked = c.autoApproveGeminiMcp !== false;
    $('autoRecoverGeminiHang').checked = Boolean(c.autoRecoverGeminiHang);
    try {
      const extVer = chrome.runtime.getManifest?.().version;
      if (extVer) {
        const h1 = document.querySelector('h1');
        if (h1) h1.title = `Extension v${extVer}`;
      }
    } catch {}
    await refreshStatus(true);
  } catch (err) {
    setStatus(err.message, 'err');
  }
}

$('toggleTokenBtn').addEventListener('click', () => {
  const inp = $('token');
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  $('toggleTokenBtn').textContent = show ? '隐藏' : '显示';
});

$('saveAndTestBtn').addEventListener('click', async () => {
  try {
    await sendBg({
      type: 'SAVE_CONFIG',
      config: {
        mcpUrl: $('mcpUrl').value.trim(),
        token: $('token').value.trim(),
        preset: $('preset').value,
        hostOsOverride: $('hostOsOverride').value,
        maxAutoSteps: (() => {
          const v = Number($('maxAutoSteps').value);
          return Number.isFinite(v) && v >= 0 ? Math.min(500, Math.floor(v)) : 0;
        })(),
        autoRun: $('autoRun').checked,
        autoSubmit: $('autoSubmit').checked,
        autoAttachAiStudio: $('autoAttachAiStudio').checked,
        autoApproveGeminiMcp: $('autoApproveGeminiMcp').checked,
        autoRecoverGeminiHang: $('autoRecoverGeminiHang').checked,
      },
    });
    await refreshStatus(true);
  } catch (err) {
    setStatus(`保存失败：${err.message}`, 'err');
  }
});

$('copyAiStudioBtn').addEventListener('click', async () => {
  try {
    const res = await sendBg({ type: 'GET_AI_STUDIO_JSON' });
    await navigator.clipboard.writeText(res.json);
    setStatus(`已复制 ${res.count} 个 Gemini 兼容函数定义，请粘贴到 AI Studio → Function calling → Edit`, 'ok');
  } catch (err) {
    setStatus(err.message, 'err');
  }
});

$('copyPromptBtn').addEventListener('click', async () => {
  try {
    const res = await sendBg({ type: 'GET_SYSTEM_PROMPT' });
    await navigator.clipboard.writeText(res.prompt);
    const osLabel = OS_LABELS[res.hostOs] || '通用';
    setStatus(`已复制 ${osLabel} 本机控制提示词（含 ${res.toolCount} 个工具说明）`, 'ok');
  } catch (err) {
    setStatus(err.message, 'err');
  }
});

init();
