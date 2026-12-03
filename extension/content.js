(() => {
  if (window.__AGENTDOCK_UNIVERSAL_BRIDGE_LOADED__) return;
  window.__AGENTDOCK_UNIVERSAL_BRIDGE_LOADED__ = true;

  const SITE = location.hostname.includes('aistudio.google.com') ? 'aistudio' : 'gemini';
  const PLACEHOLDER_TOOLS = new Set(['工具名', 'tool_name', 'example_tool', 'your_tool_name']);

  const state = {
    expanded: false,
    connected: false,
    hasToken: false,
    version: '',
    toolCount: 0,
    selectedToolCount: 0,
    autoRun: false,
    autoSubmit: true,
    maxAutoSteps: 10,
    autoSteps: 0,
    busy: false,
    halted: false,
    statusText: '正在连接本机 AgentDock...',
    pendingQueue: [], // { id, kind: 'fenced' | 'function-call', calls: [{tool, arguments}], element? }
    history: [],
    seenByNode: new WeakMap(), // Element -> Set<string> so repeat tool calls in later turns are never dropped
    streamRetryTimer: null,
    nextItemSeq: 1,
    bootstrappedAt: Date.now(),
  };

  function hasSeenOnNode(el, key) {
    const set = state.seenByNode.get(el);
    return Boolean(set && set.has(key));
  }

  function markSeenOnNode(el, key) {
    let set = state.seenByNode.get(el);
    if (!set) {
      set = new Set();
      state.seenByNode.set(el, set);
    }
    set.add(key);
  }

  function stableHash(str) {
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  async function sendBg(msg) {
    const res = await chrome.runtime.sendMessage(msg);
    if (!res || !res.ok) {
      throw new Error(res?.error || '扩展后台通信失败');
    }
    return res;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isModelStreaming() {
    if (SITE === 'aistudio') {
      const stopBtn = document.querySelector(
        'button[aria-label*="Stop" i], button[aria-label*="停止" i], ms-run-button button.stoppable'
      );
      return Boolean(stopBtn && isVisible(stopBtn) && !stopBtn.disabled);
    }
    const stopBtn = document.querySelector(
      'button[aria-label*="Stop" i], button[aria-label*="停止" i], .stop-icon'
    );
    return Boolean(stopBtn && isVisible(stopBtn));
  }

  function findPromptInput() {
    if (SITE === 'aistudio') {
      const selectors = [
        'ms-prompt-box textarea',
        'ms-autosize-textarea textarea',
        'textarea[aria-label*="Type something" i]',
        'textarea[aria-label*="prompt" i]',
        'textarea[placeholder*="Start typing" i]',
        'footer textarea',
        'textarea',
      ];
      for (const sel of selectors) {
        const list = [...document.querySelectorAll(sel)].filter(
          el => isVisible(el) && !el.disabled && !el.closest('#agentdock-bridge-host')
        );
        if (list.length > 0) return list[list.length - 1];
      }
      return null;
    }

    const geminiSelectors = [
      'input-area-v2 rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea .ql-editor[contenteditable="true"]',
      '.ql-editor[contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'textarea',
    ];
    for (const sel of geminiSelectors) {
      const list = [...document.querySelectorAll(sel)].filter(
        el => isVisible(el) && !el.disabled && !el.closest('#agentdock-bridge-host')
      );
      if (list.length > 0) return list[list.length - 1];
    }
    return null;
  }

  function setInputValue(el, text) {
    if (!el) return false;
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      let usedExec = false;
      try {
        el.select();
        usedExec = document.execCommand('insertText', false, text) && el.value === text;
      } catch {}
      if (!usedExec) {
        if (setter) setter.call(el, text);
        else el.value = text;
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, composed: true, key: ' ' }));
      return true;
    }
    if (el.isContentEditable) {
      try {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        selection.removeAllRanges();
        selection.addRange(range);
        if (!document.execCommand('insertText', false, text) || !(el.textContent || '').includes(text.slice(0, 24))) {
          el.textContent = text;
        }
      } catch {
        el.textContent = text;
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      return true;
    }
    return false;
  }

  function clickSendButton() {
    if (SITE === 'aistudio') {
      const selectors = [
        'ms-run-button button:not([disabled])',
        'button[aria-label="Run" i]:not([disabled])',
        'button[aria-label*="Run" i]:not([disabled])',
        'button.run-button:not([disabled])',
      ];
      for (const sel of selectors) {
        const btn = document.querySelector(sel);
        if (btn && isVisible(btn)) {
          btn.click();
          return true;
        }
      }
      const input = findPromptInput();
      if (input) {
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true })
        );
        return true;
      }
      return false;
    }

    const geminiSend = [
      'button[aria-label*="Send" i]:not([disabled])',
      'button[aria-label*="发送" i]:not([disabled])',
      'button.send-button:not([disabled])',
    ];
    for (const sel of geminiSend) {
      const btn = document.querySelector(sel);
      if (btn && isVisible(btn)) {
        btn.click();
        return true;
      }
    }
    const input = findPromptInput();
    if (input) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      return true;
    }
    return false;
  }

  function isInsideUserTurn(el) {
    if (!el) return false;
    if (el.closest('textarea, input, [contenteditable="true"], #agentdock-bridge-host')) return true;
    const turn = el.closest(
      '[data-turn-role="User"], .user-prompt-container, user-query, .query-content, [class*="user-turn" i]'
    );
    return Boolean(turn);
  }

  function parseToolBlockJson(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const calls = list
        .filter(
          item =>
            item &&
            typeof item === 'object' &&
            typeof item.tool === 'string' &&
            item.tool.trim() &&
            !PLACEHOLDER_TOOLS.has(item.tool.trim())
        )
        .map(item => ({
          tool: item.tool.trim(),
          arguments:
            item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
              ? item.arguments
              : {},
        }));
      return calls.length > 0 ? calls : null;
    } catch {
      return null;
    }
  }

  function scanForToolCalls(bootstrapOnly = false) {
    if (isModelStreaming()) {
      // Retry shortly after streaming ends even if the Stop button hides via attribute change only.
      if (!bootstrapOnly && !state.streamRetryTimer) {
        state.streamRetryTimer = setTimeout(() => {
          state.streamRetryTimer = null;
          scanForToolCalls(false);
        }, 850);
      }
      return;
    }
    if (state.streamRetryTimer) {
      clearTimeout(state.streamRetryTimer);
      state.streamRetryTimer = null;
    }

    const codeNodes = document.querySelectorAll(
      'model-response code-block pre code[data-test-id="code-content"], pre code, code-block code, ms-code-block code'
    );
    let added = 0;

    for (const codeEl of codeNodes) {
      if (isInsideUserTurn(codeEl)) continue;
      // Skip AI Studio native function-call argument blocks here; handled below as native function-call cards.
      if (codeEl.closest('ms-function-call-chunk')) continue;
      const pre = codeEl.closest('pre, code-block, ms-code-block') || codeEl;
      const langHint = `${codeEl.className || ''} ${pre.className || ''} ${pre.getAttribute('language') || ''}`.toLowerCase();
      const headerText = (pre.parentElement?.querySelector('.code-block-decoration, .header, header, .language')?.textContent || '').toLowerCase();
      const raw = (codeEl.textContent || '').trim();

      const looksLikeBridge =
        langHint.includes('agentdock-tool') ||
        headerText.includes('agentdock-tool') ||
        (raw.startsWith('{') && raw.includes('"tool"') && raw.includes('"arguments"')) ||
        (raw.startsWith('[') && raw.includes('"tool"') && raw.includes('"arguments"'));

      if (!looksLikeBridge) continue;
      const calls = parseToolBlockJson(raw);
      if (!calls) continue;

      const hash = `fenced-${stableHash(raw)}`;
      if (hasSeenOnNode(pre, hash)) continue;
      markSeenOnNode(pre, hash);

      if (!bootstrapOnly) {
        state.pendingQueue.push({ id: `${hash}-${state.nextItemSeq++}`, kind: 'fenced', calls });
        added++;
      }
    }

    // Detect AI Studio native Function Call cards waiting for a response (verified live DOM selectors)
    if (SITE === 'aistudio') {
      const fnContainers = document.querySelectorAll('ms-function-call-chunk');
      for (const box of fnContainers) {
        if (isInsideUserTurn(box)) continue;
        const responseInput = box.querySelector(
          'form.input-form input[aria-label*="function response" i], form.input-form input[placeholder*="function response" i], form.input-form input[type="text"], form.input-form textarea'
        );
        if (!responseInput || !isVisible(responseInput)) continue;
        const currentVal = (responseInput.value ?? responseInput.textContent ?? '').trim();
        if (currentVal && currentVal !== '{}' && currentVal !== '{\n}') continue;

        const titleEl = box.querySelector('mat-panel-title .title-text, .mat-expansion-panel-header-title .title-text, .title-text');
        let toolName = (titleEl?.textContent || '').trim();
        if (!toolName) {
          const text = box.textContent || '';
          const nameMatch = text.match(/([a-z][a-z0-9_]{2,60})\s*\(/i);
          if (nameMatch) toolName = nameMatch[1];
        }
        if (!toolName || PLACEHOLDER_TOOLS.has(toolName)) continue;

        let args = {};
        const argsCodeEl = box.querySelector('.mat-expansion-panel-body pre code, pre code');
        const argsRaw = (argsCodeEl?.textContent || '').trim();
        if (argsRaw) {
          try {
            const parsed = JSON.parse(argsRaw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
          } catch {}
        }

        const hash = `fncall-${stableHash(toolName + '::' + JSON.stringify(args))}`;
        if (hasSeenOnNode(box, hash)) continue;
        markSeenOnNode(box, hash);

        if (!bootstrapOnly) {
          state.pendingQueue.push({
            id: `${hash}-${state.nextItemSeq++}`,
            kind: 'function-call',
            calls: [{ tool: toolName, arguments: args }],
            responseInput,
            container: box,
          });
          added++;
        }
      }
    }

    if (added > 0) {
      renderHud();
      if (state.autoRun && !state.halted && !state.busy) {
        void processNextPending(true);
      }
    }
  }

  async function executePendingItem(item, isAuto = false) {
    if (state.busy) return;
    if (isAuto && state.autoSteps >= state.maxAutoSteps) {
      state.halted = true;
      state.statusText = `已达到自动步数上限 (${state.maxAutoSteps})，已暂停等待人工确认。`;
      renderHud();
      return;
    }

    state.busy = true;
    state.statusText = `正在执行 ${item.calls.map(c => c.tool).join(', ')}...`;
    renderHud();

    try {
      const results = [];
      for (const call of item.calls) {
        const res = await sendBg({
          type: 'CALL_TOOL',
          tool: call.tool,
          arguments: call.arguments,
        });
        results.push({
          tool: call.tool,
          ok: !res.isError,
          elapsedMs: res.elapsedMs,
          output: res.text,
        });
      }

      if (item.kind === 'function-call' && item.responseInput && document.contains(item.responseInput)) {
        // AI Studio's function response input is <input type="text">, so compact single-line JSON avoids newline stripping!
        const payloadObj = results.length === 1
          ? { ok: results[0].ok, result: results[0].output }
          : { results };
        const payload = JSON.stringify(payloadObj);
        setInputValue(item.responseInput, payload);
        if (state.autoSubmit) {
          const trySubmitFnCard = attempt => {
            const form = item.container?.querySelector('form.input-form') || item.container;
            const submitBtn =
              form?.querySelector('button[type="submit"], button[aria-label*="Submit" i], button[aria-label*="Send" i], button:not([aria-expanded])') ||
              null;
            if (submitBtn && isVisible(submitBtn) && !submitBtn.disabled && submitBtn.getAttribute('aria-disabled') !== 'true') {
              submitBtn.click();
              return;
            }
            if (attempt < 8) {
              // Give Angular ReactiveForms time to mark the control dirty/valid before enabling submit
              try {
                item.responseInput.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText' }));
              } catch {}
              setTimeout(() => trySubmitFnCard(attempt + 1), 150);
            }
          };
          setTimeout(() => trySubmitFnCard(0), 200);
        }
      } else {
        const replyBlock = results
          .map(
            r =>
              `<agentdock_result tool="${r.tool}" ok="${r.ok}" elapsed_ms="${r.elapsedMs}">\n${r.output}\n</agentdock_result>`
          )
          .join('\n\n');

        const input = findPromptInput();
        if (input) {
          setInputValue(input, replyBlock);
          if (state.autoSubmit) {
            // Give Gemini's input bar ~350ms to swap the mic icon for the Send button
            setTimeout(() => clickSendButton(), 350);
          }
        } else {
          await navigator.clipboard.writeText(replyBlock);
          state.statusText = '未找到输入框，执行结果已复制到剪贴板！';
        }
      }

      if (isAuto) state.autoSteps++;
      state.pendingQueue = state.pendingQueue.filter(p => p.id !== item.id);
      await refreshContentState();
      state.statusText = `已完成 ${item.calls.map(c => c.tool).join(', ')}`;
    } catch (err) {
      state.statusText = `执行失败：${err.message}`;
    } finally {
      state.busy = false;
      renderHud();
      // Drain remaining parallel/queued calls automatically when autoRun is enabled
      if (isAuto && state.autoRun && !state.halted && state.pendingQueue.length > 0 && state.autoSteps < state.maxAutoSteps) {
        setTimeout(() => void processNextPending(true), 450);
      }
    }
  }

  async function processNextPending(isAuto = false) {
    if (state.busy || state.pendingQueue.length === 0) return;
    await executePendingItem(state.pendingQueue[0], isAuto);
  }

  async function refreshContentState() {
    try {
      const res = await sendBg({ type: 'GET_CONTENT_STATE' });
      state.hasToken = Boolean(res.config?.hasToken);
      state.autoRun = Boolean(res.config?.autoRun);
      state.autoSubmit = res.config?.autoSubmit !== false;
      state.maxAutoSteps = Number(res.config?.maxAutoSteps) || 10;
      state.toolCount = res.toolCount || 0;
      state.selectedToolCount = res.selectedToolCount || 0;
      state.history = res.history || [];
      if (res.health?.ok) {
        state.connected = true;
        state.version = res.health.version || '';
      }
    } catch {
      // Ignore transient errors
    }
  }

  async function pingHost() {
    try {
      const res = await sendBg({ type: 'PING_AND_LIST' });
      state.connected = Boolean(res.health?.ok);
      state.version = res.health?.version || '';
      state.toolCount = res.toolCount || 0;
      state.selectedToolCount = res.selectedToolCount || 0;
      if (res.toolsError) {
        state.statusText = `在线 (v${state.version}) · ${res.toolsError}`;
      } else {
        state.statusText = `已连本机 AgentDock v${state.version}（${state.selectedToolCount}/${state.toolCount} 工具）`;
      }
    } catch (err) {
      state.connected = false;
      state.statusText = `未连到本机 AgentDock：${err.message}`;
    }
    await refreshContentState();
    renderHud();
  }

  // ---- Shadow DOM Floating HUD ----
  const host = document.createElement('div');
  host.id = 'agentdock-bridge-host';
  host.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:2147483646;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;';
  const shadow = host.attachShadow({ mode: 'open' });

  const styleEl = document.createElement('style');
  styleEl.textContent = `
    * { box-sizing: border-box; }
    .pill {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 8px 13px; border-radius: 999px;
      background: rgba(13, 17, 23, 0.92); color: #e6edf3;
      border: 1px solid #30363d; box-shadow: 0 8px 24px rgba(0,0,0,0.4);
      cursor: pointer; font-size: 12px; font-weight: 600; user-select: none;
      backdrop-filter: blur(10px);
    }
    .pill:hover { border-color: #58a6ff; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #6e7681; flex-shrink: 0; }
    .dot.ok { background: #3fb950; box-shadow: 0 0 8px #3fb95099; }
    .dot.warn { background: #d29922; }
    .dot.err { background: #f85149; }
    .count {
      background: #1f6feb; color: #fff; border-radius: 999px;
      padding: 1px 6px; font-size: 11px;
    }
    .panel {
      width: 368px; max-height: 78vh; overflow-y: auto;
      background: rgba(13, 17, 23, 0.96); color: #e6edf3;
      border: 1px solid #30363d; border-radius: 14px;
      box-shadow: 0 12px 36px rgba(0,0,0,0.55);
      padding: 13px; display: flex; flex-direction: column; gap: 10px;
      font-size: 12px; backdrop-filter: blur(12px);
    }
    .top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .top-left { display: flex; align-items: center; gap: 7px; font-weight: 600; font-size: 13px; }
    .top-btns { display: flex; gap: 5px; }
    button {
      cursor: pointer; border-radius: 7px; font-size: 12px; font-weight: 500;
      padding: 6px 9px; border: 1px solid #30363d; background: #21262d; color: #e6edf3;
    }
    button:hover { background: #30363d; }
    button.primary { background: #238636; border-color: #2ea043; color: #fff; }
    button.primary:hover { background: #2ea043; }
    button.danger { background: #da3633; border-color: #f85149; color: #fff; }
    button.small { padding: 3px 7px; font-size: 11px; }
    .status {
      font-size: 11px; color: #8b949e; background: #161b22;
      border: 1px solid #21262d; border-radius: 8px; padding: 7px 9px;
      line-height: 1.45; word-break: break-word;
    }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .toggle { display: flex; align-items: center; gap: 6px; cursor: pointer; font-size: 12px; }
    .section-title { font-size: 11px; color: #8b949e; font-weight: 600; margin-top: 2px; }
    .pending-card {
      background: #161b22; border: 1px solid #388bfd66; border-radius: 9px;
      padding: 9px; display: flex; flex-direction: column; gap: 6px;
    }
    .pending-card pre {
      margin: 0; background: #0d1117; border: 1px solid #21262d; border-radius: 6px;
      padding: 6px; max-height: 110px; overflow: auto; font-size: 11px; color: #79c0ff;
      white-space: pre-wrap; word-break: break-all;
    }
    .hist { display: flex; flex-direction: column; gap: 4px; max-height: 150px; overflow-y: auto; }
    .hist-item {
      background: #161b22; border: 1px solid #21262d; border-radius: 7px;
      padding: 6px 8px; font-size: 11px;
    }
    .hist-head { display: flex; justify-content: space-between; font-weight: 600; }
    .hist-ok { color: #3fb950; }
    .hist-err { color: #f85149; }
    .hist-prev { color: #8b949e; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  `;
  const rootEl = document.createElement('div');
  shadow.appendChild(styleEl);
  shadow.appendChild(rootEl);
  document.documentElement.appendChild(host);

  function esc(str) {
    return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function renderHud() {
    const dotClass = !state.connected ? 'err' : !state.hasToken || state.toolCount === 0 ? 'warn' : 'ok';
    if (!state.expanded) {
      rootEl.innerHTML = `
        <div class="pill" id="openBtn" title="打开 AgentDock 本机控制面板">
          <span class="dot ${dotClass}"></span>
          <span>AgentDock ${state.version ? `v${esc(state.version)}` : ''}</span>
          ${state.pendingQueue.length > 0 ? `<span class="count">${state.pendingQueue.length}</span>` : ''}
        </div>
      `;
      shadow.getElementById('openBtn')?.addEventListener('click', () => {
        state.expanded = true;
        renderHud();
      });
      return;
    }

    const pendingHtml = state.pendingQueue
      .map(
        (item, idx) => `
      <div class="pending-card">
        <div class="row">
          <strong>⚡ ${esc(item.calls.map(c => c.tool).join(' + '))}</strong>
          <span style="color:#8b949e;font-size:11px;">${item.kind === 'function-call' ? 'Function Call' : 'Tool Block'}</span>
        </div>
        <pre>${esc(JSON.stringify(item.calls, null, 2))}</pre>
        <div class="row">
          <button class="primary small" data-exec="${idx}" ${state.busy ? 'disabled' : ''}>执行并回传结果</button>
          <button class="small" data-skip="${idx}">忽略</button>
        </div>
      </div>`
      )
      .join('');

    const histHtml = state.history
      .slice(0, 6)
      .map(
        h => `
      <div class="hist-item">
        <div class="hist-head">
          <span class="${h.ok ? 'hist-ok' : 'hist-err'}">${h.ok ? '✓' : '✗'} ${esc(h.tool)}</span>
          <span style="color:#8b949e;">${h.elapsedMs || 0}ms</span>
        </div>
        <div class="hist-prev">${esc(h.preview)}</div>
      </div>`
      )
      .join('');

    const warnBanner = !state.hasToken
      ? `<div class="pending-card" style="border-color:#d2992288;color:#f0c674;">
           <strong>⚠️ 尚未配置 Bearer Token（当前 0 个工具）</strong>
           <div style="font-size:11px;line-height:1.45;color:#e6edf3;">
             请点击 Chrome 右上角 <strong>AgentDock 蓝绿圆环图标</strong> → 粘贴 AgentDock 控制面板中的 <strong>Bearer Token</strong> → 点击「保存并测试连接」。保存后此处会自动变绿！
           </div>
         </div>`
      : '';

    rootEl.innerHTML = `
      <div class="panel">
        <div class="top">
          <div class="top-left">
            <span class="dot ${dotClass}"></span>
            <span>AgentDock · ${SITE === 'aistudio' ? 'AI Studio' : 'Gemini Web'}</span>
          </div>
          <div class="top-btns">
            <button class="small" id="refreshBtn" title="重新检测本机 AgentDock">刷新</button>
            <button class="small" id="closeBtn">收起</button>
          </div>
        </div>

        <div class="status">${esc(state.statusText)}</div>
        ${warnBanner}

        <div class="row">
          <label class="toggle">
            <input type="checkbox" id="autoRunChk" ${state.autoRun ? 'checked' : ''} />
            <span>自动执行循环 (${state.autoSteps}/${state.maxAutoSteps})</span>
          </label>
          <button class="danger small" id="haltBtn">${state.halted ? '已暂停(点击恢复)' : '紧急停止'}</button>
        </div>

        <div class="grid">
          <button id="injectPromptBtn">📋 注入控制提示词</button>
          <button id="copyFnBtn">🧩 复制函数 JSON</button>
          <button id="selfTestBtn">🧪 本机环境自检</button>
          <button id="scanNowBtn">🔍 扫描当前回复</button>
        </div>

        ${state.pendingQueue.length > 0 ? `<div class="section-title">待执行本机工具 (${state.pendingQueue.length})</div>${pendingHtml}` : ''}

        ${histHtml ? `<div class="section-title">最近执行记录</div><div class="hist">${histHtml}</div>` : ''}
      </div>
    `;

    shadow.getElementById('closeBtn')?.addEventListener('click', () => {
      state.expanded = false;
      renderHud();
    });
    shadow.getElementById('refreshBtn')?.addEventListener('click', () => void pingHost());
    shadow.getElementById('autoRunChk')?.addEventListener('change', async e => {
      state.autoRun = e.target.checked;
      state.halted = false;
      state.autoSteps = 0;
      await sendBg({ type: 'SET_AUTO_RUN', autoRun: state.autoRun }).catch(() => {});
      renderHud();
      if (state.autoRun && state.pendingQueue.length > 0) void processNextPending(true);
    });
    shadow.getElementById('haltBtn')?.addEventListener('click', () => {
      state.halted = !state.halted;
      if (!state.halted) state.autoSteps = 0;
      state.statusText = state.halted ? '已紧急暂停自动执行。' : '已恢复执行并重置步数计数。';
      renderHud();
    });
    shadow.getElementById('injectPromptBtn')?.addEventListener('click', async () => {
      try {
        const res = await sendBg({ type: 'GET_SYSTEM_PROMPT' });
        const inp = findPromptInput();
        if (inp && setInputValue(inp, res.prompt)) {
          state.statusText = `已将 ${res.toolCount} 个本机工具的控制提示词注入输入框，点击发送即可启用！`;
        } else {
          await navigator.clipboard.writeText(res.prompt);
          state.statusText = `已复制控制提示词到剪贴板（${res.toolCount} 个工具），请直接粘贴到对话或 System Instructions。`;
        }
      } catch (err) {
        state.statusText = `注入失败：${err.message}`;
      }
      renderHud();
    });
    shadow.getElementById('copyFnBtn')?.addEventListener('click', async () => {
      try {
        const res = await sendBg({ type: 'GET_AI_STUDIO_JSON' });
        await navigator.clipboard.writeText(res.json);
        state.statusText = `已复制 ${res.count} 个函数声明 JSON！请在 AI Studio 右侧开启 Function calling → Edit 粘贴。`;
      } catch (err) {
        state.statusText = `导出失败：${err.message}`;
      }
      renderHud();
    });
    shadow.getElementById('selfTestBtn')?.addEventListener('click', async () => {
      state.statusText = '正在调用本机 agentdock_context...';
      renderHud();
      try {
        const res = await sendBg({ type: 'CALL_TOOL', tool: 'agentdock_context', arguments: {} });
        await refreshContentState();
        state.statusText = `本机自检成功 (${res.elapsedMs}ms)：${res.text.slice(0, 180)}`;
      } catch (err) {
        state.statusText = `自检失败：${err.message}`;
      }
      renderHud();
    });
    shadow.getElementById('scanNowBtn')?.addEventListener('click', () => {
      scanForToolCalls(false);
      if (state.pendingQueue.length === 0) {
        state.statusText = '当前页面未发现新的未执行工具调用块。';
        renderHud();
      }
    });

    shadow.querySelectorAll('[data-exec]').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-exec'));
        const item = state.pendingQueue[idx];
        if (item) void executePendingItem(item, false);
      });
    });
    shadow.querySelectorAll('[data-skip]').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-skip'));
        state.pendingQueue.splice(idx, 1);
        renderHud();
      });
    });
  }

  // Auto-refresh HUD status immediately when user saves Bearer Token in popup
  try {
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && (changes.token || changes.mcpUrl || changes.preset || changes.autoRun)) {
        void pingHost();
      }
    });
  } catch {}

  // Bootstrap: ignore pre-existing blocks in already-open chat history
  setTimeout(() => {
    scanForToolCalls(true);
    void pingHost();
  }, 1500);

  let debounceTimer = null;
  const observer = new MutationObserver(() => {
    if (Date.now() - state.bootstrappedAt < 2500) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => scanForToolCalls(false), 1200);
  });
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true });

  renderHud();
})();
