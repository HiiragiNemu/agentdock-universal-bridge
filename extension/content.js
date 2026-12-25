(() => {
  if (window.__AGENTDOCK_UNIVERSAL_BRIDGE_LOADED__) return;
  window.__AGENTDOCK_UNIVERSAL_BRIDGE_LOADED__ = true;

  const SITE = location.hostname.includes('aistudio.google.com') ? 'aistudio' : 'gemini';
  const EXT_VERSION = (() => {
    try { return chrome.runtime?.getManifest?.()?.version || ''; } catch { return ''; }
  })();
  // Shared DOM epoch token across Chrome MV3 isolated worlds: when the extension reloads and re-injects
  // into an open tab, any previous v1.5.3+ isolated world sees the epoch change (or lost chrome.runtime.id)
  // and immediately kills its own setInterval / MutationObserver / listeners with zero zombie leaks.
  const MY_EPOCH = `${EXT_VERSION || '0'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const LEGACY_ZOMBIE_DETECTED = document.documentElement.dataset.agentdockLegacyZombie === '1';
  document.documentElement.dataset.agentdockBridgeEpoch = MY_EPOCH;
  try {
    window.dispatchEvent(new CustomEvent('agentdock-bridge-superseded', { detail: { epoch: MY_EPOCH } }));
  } catch {}
  const lifecycleAc = new AbortController();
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
    autoAttachAiStudio: true,
    autoApproveGeminiMcp: true,
    autoRecoverGeminiHang: true,
    legacyZombieDetected: LEGACY_ZOMBIE_DETECTED,
    maxAutoSteps: 0, // 0 = unlimited for long-horizon automation
    haltReason: '', // 'manual' | 'loop' | 'cap'
    lastRealUserTurnCount: 0,
    navGeneration: 0,
    navBootstrappedUntil: Date.now() + 2500,
    navBootstrapTimer: null,
    repeatSignature: '',
    repeatStreak: 0,
    knownTools: new Set(),
    geminiConnectingSince: 0,
    geminiLastStreamLen: -1,
    geminiLastSnapshotHash: '',
    geminiStuckAlerted: false,
    geminiStuckRecoveryCount: 0,
    geminiRecoveryLimitHit: false,
    lastGeminiRecoverAt: 0,
    lastNativeApproveAt: 0,
    lastUrlContextAutoEnableAt: 0,
    geminiSkillCreated: false,
    clickedApproveBtns: new WeakSet(),
    contextInvalidated: false,
    watcherTimerId: null,
    autoSteps: 0,
    busy: false,
    busyStartedAt: 0,
    busyToolLabel: '',
    busyItemId: '',
    busyTickerId: null,
    mounting: false,
    aiStudioBridgeMode: '', // 'system' | 'native' | ''
    aiStudioFnActive: false,
    aiStudioVerifiedCount: 0,
    lastMountError: '',
    halted: false,
    statusText: '正在连接本机 AgentDock...',
    pendingQueue: [], // { id, kind: 'fenced' | 'function-call', calls: [{tool, arguments}], element? }
    history: [],
    seenByNode: new WeakMap(), // Element -> Set<string> so repeat tool calls in later turns are never dropped
    autoAttachAttemptedUrls: new Set(),
    lastObservedUrl: location.href,
    lastObservedModel: '',
    lastSawModelUnavailable: false,
    lastSawThoughtSigError: false,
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

  let debounceTimer = null;
  let bootstrapTimer = null;
  let storageChangeListener = null;

  function cleanupBridgeInstance() {
    if (state.watcherTimerId) {
      clearInterval(state.watcherTimerId);
      state.watcherTimerId = null;
    }
    if (state.streamRetryTimer) {
      clearTimeout(state.streamRetryTimer);
      state.streamRetryTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (bootstrapTimer) {
      clearTimeout(bootstrapTimer);
      bootstrapTimer = null;
    }
    if (state.navBootstrapTimer) {
      clearTimeout(state.navBootstrapTimer);
      state.navBootstrapTimer = null;
    }
    if (state.busyTickerId) {
      clearInterval(state.busyTickerId);
      state.busyTickerId = null;
    }
    try { lifecycleAc.abort(); } catch {}
    if (storageChangeListener) {
      try { chrome.storage?.onChanged?.removeListener?.(storageChangeListener); } catch {}
      storageChangeListener = null;
    }
    try { observer.disconnect(); } catch {}
    try { document.getElementById('agentdock-compact-style')?.remove(); } catch {}
  }
  window.__AGENTDOCK_CLEANUP__ = cleanupBridgeInstance;

  function isBridgeAlive() {
    if (state.contextInvalidated) return false;
    if (document.documentElement.dataset.agentdockBridgeEpoch !== MY_EPOCH) return false;
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function selfDestructIfOrphaned() {
    if (isBridgeAlive()) return false;
    const superseded = document.documentElement.dataset.agentdockBridgeEpoch !== MY_EPOCH;
    state.contextInvalidated = true;
    state.halted = true;
    cleanupBridgeInstance();
    if (!superseded) {
      state.statusText = '扩展刚完成更新升级，当前旧标签页通信已失效。请点下方「🔄 刷新本页」（或按 F5），刷新后会自动加载新版继续运行！';
      renderHud();
    }
    return true;
  }

  window.addEventListener(
    'agentdock-bridge-superseded',
    e => {
      if (e?.detail?.epoch !== MY_EPOCH) {
        selfDestructIfOrphaned();
      }
    },
    { signal: lifecycleAc.signal }
  );

  function markContextInvalidated() {
    if (state.contextInvalidated) return;
    const superseded = document.documentElement.dataset.agentdockBridgeEpoch !== MY_EPOCH;
    state.contextInvalidated = true;
    state.halted = true;
    cleanupBridgeInstance();
    if (!superseded) {
      state.statusText = '扩展刚完成更新升级，当前旧标签页通信已失效。请点下方「🔄 刷新本页」（或按 F5），刷新后会自动加载新版继续运行！';
      renderHud();
    }
  }

  async function sendBg(msg) {
    if (state.contextInvalidated) {
      throw new Error('扩展已更新，请按 F5 刷新当前页面');
    }
    try {
      const res = await chrome.runtime.sendMessage(msg);
      if (!res || !res.ok) {
        throw new Error(res?.error || '扩展后台通信失败');
      }
      return res;
    } catch (err) {
      const text = String(err?.message || err || '');
      if (/Extension context invalidated|context invalidated|Receiving end does not exist/i.test(text)) {
        markContextInvalidated();
      }
      throw err;
    }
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
      // IMPORTANT: Never use substring `button[aria-label*="Stop" i]`!
      // Every active Function Call card in edit mode renders `<button aria-label="Stop editing">` (`[✓]`),
      // and code blocks render `aria-label="Stop preview"`, which would falsely report streaming forever!
      const exactStop = document.querySelector(
        'ms-run-button button[aria-label="Stop" i], ms-run-button button[aria-label="停止"], button[aria-label="Stop generating" i], button[aria-label="停止生成"]'
      );
      if (exactStop && isVisible(exactStop) && !exactStop.disabled) return true;
      const spinEl = document.querySelector('ms-run-button .spin');
      if (spinEl && isVisible(spinEl)) return true;
      const runBtns = document.querySelectorAll('ms-run-button button');
      for (const btn of runBtns) {
        const txt = (btn.textContent || '').trim();
        if (isVisible(btn) && !btn.disabled && (/^stop$/i.test(txt) || txt === '停止')) {
          return true;
        }
      }
      return false;
    }
    const stopBtn = document.querySelector(
      'gem-icon-button.send-button.stop, gem-icon-button.send-button.stop button, input-area-v2 mat-icon[fonticon="stop"], button[aria-label="停止回答"], button[aria-label="Stop response" i], button[aria-label="停止生成"], button[aria-label="Stop generating" i], button[aria-label="Stop" i], button[aria-label="停止"], .stop-icon'
    );
    if (stopBtn && isVisible(stopBtn)) return true;
    // Tier 3 semantic fallback: visible composer button whose clean label is Stop / 停止回答
    const composer = findComposerRegion();
    if (composer) {
      for (const b of composer.querySelectorAll('button:not([disabled]):not([aria-disabled="true"])')) {
        if (!isVisible(b)) continue;
        const lbl = (b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, ' ').trim();
        if (/^(?:stop|stop response|stop generating|停止|停止回答|停止生成)$/i.test(lbl)) return true;
      }
    }
    return false;
  }

  function findStructuralBottomComposerInput() {
    const vh = window.innerHeight || 800;
    const candidates = [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')].filter(el => {
      if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      if (
        el.closest(
          '#agentdock-bridge-host, nav, aside, header, [role="dialog"], mat-dialog-container, ms-system-instructions, ms-sliding-right-panel, .ms-sliding-right-panel-dialog, skill-editor'
        )
      ) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width >= 140 && rect.height >= 18 && rect.bottom >= vh * 0.45;
    });
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.bottom * 0.5 + rb.width - (ra.bottom * 0.5 + ra.width);
    });
    return candidates[0];
  }

  function findComposerRegion() {
    const inp = findPromptInput();
    if (!inp) return null;
    let cur = inp.parentElement;
    let best = null;
    for (let depth = 0; cur && cur !== document.body && depth < 6; depth++) {
      const rect = cur.getBoundingClientRect();
      if (rect.height > 0 && rect.height <= 360 && rect.width >= 200) {
        if (cur.querySelector('button, [role="button"]')) best = cur;
        if (/^(FORM|FOOTER)$/.test(cur.tagName) || cur.getAttribute('role') === 'region') break;
      }
      cur = cur.parentElement;
    }
    return best;
  }

  function findSendButtonStructuralFallback() {
    if (isModelStreaming()) return null;
    const region = findComposerRegion();
    if (!region) return null;
    const EXCLUDE_RE = /(?:stop|停止|attach|upload|上传|mic|voice|语音|麦克风|tools|工具|close|关闭|menu|菜单|add|添加|more|更多|model|模型|mode|模式|picker|选择|切换|neon|hydrogen|helium|flash|thinking|思考|auto|快速|canvas|research|研究|screen|共享屏幕)/i;
    const btns = [...region.querySelectorAll('button:not([disabled]):not([aria-disabled="true"])')].filter(b => {
      if (!isVisible(b) || b.closest('#agentdock-bridge-host') || b.closest('.stop')) return false;
      // Never mistake model/mode dropdown triggers (e.g. "Neon 高 ▾") for the Send button
      if (b.getAttribute('aria-haspopup') || b.hasAttribute('aria-expanded')) return false;
      const aria = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${(b.textContent || '').trim()}`;
      if (EXCLUDE_RE.test(aria)) return false;
      return true;
    });
    if (btns.length === 0) return null;
    // Rightmost visible action button in the composer footer is reliably the Send/Run submit trigger
    btns.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
    return btns[0];
  }

  function findGeminiSendButton({ allowStructural = true } = {}) {
    if (SITE !== 'gemini' || isModelStreaming()) return null;
    const isValidSendBtn = btn => {
      if (!btn || !isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      if (btn.closest('#agentdock-bridge-host') || btn.closest('.stop')) return false;
      if (btn.getAttribute('aria-haspopup') || btn.hasAttribute('aria-expanded')) return false;
      const aria = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''}`;
      if (/stop|停止/i.test(aria)) return false;
      return true;
    };
    const geminiSend = [
      'gem-icon-button.send-button.has-input.submit:not(.stop) button:not([disabled]):not([aria-disabled="true"])',
      'gem-icon-button.send-button.submit:not(.stop) button:not([disabled]):not([aria-disabled="true"])',
      'button.send-button.submit:not(.stop):not([disabled]):not([aria-disabled="true"])',
      'div[data-test-id="send-button-container"].visible gem-icon-button:not(.stop) button:not([disabled]):not([aria-disabled="true"])',
      'div[data-test-id="send-button-container"] gem-icon-button:not(.stop) button:not([disabled]):not([aria-disabled="true"])',
      'div[data-test-id="send-button-container"] button:not(.stop):not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="发送"]:not(.stop):not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="提交"]:not(.stop):not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Send" i]:not(.stop):not([disabled]):not([aria-disabled="true"])',
      'button[aria-label*="Submit" i]:not(.stop):not([disabled]):not([aria-disabled="true"])',
      'button[type="submit"]:not(.stop):not([disabled]):not([aria-disabled="true"])',
      'button.send-button:not(.stop):not([disabled]):not([aria-disabled="true"])',
    ];
    for (const sel of geminiSend) {
      for (const btn of document.querySelectorAll(sel)) {
        if (isValidSendBtn(btn)) return btn;
      }
    }
    // Tier 2: semantic Material icon inside composer (live Gemini Web uses arrow_upward or send)
    const composer = findComposerRegion();
    if (composer) {
      const sendIcon = composer.querySelector(
        'mat-icon[fonticon="arrow_upward"], mat-icon[data-mat-icon-name="arrow_upward"], mat-icon[fonticon="send"], mat-icon[data-mat-icon-name="send"], [data-icon="send"]'
      );
      const iconBtn = sendIcon?.closest('button, [role="button"]');
      if (iconBtn && isValidSendBtn(iconBtn)) return iconBtn;
    }
    return allowStructural ? findSendButtonStructuralFallback() : null;
  }

  function isSameConversationPath(startedPath, currentPath) {
    if (currentPath === startedPath) return true;
    if (
      SITE === 'aistudio' &&
      /\/prompts\/new_chat\b/i.test(startedPath) &&
      /\/prompts\/[^/]+$/i.test(currentPath) &&
      !/\/prompts\/new_chat\b/i.test(currentPath)
    ) {
      return true;
    }
    if (
      SITE === 'gemini' &&
      /^\/(?:u\/\d+\/)?(?:app\/?)?$/i.test(startedPath) &&
      /^\/(?:u\/\d+\/)?app(?:\/[^/]+)?\/?$/i.test(currentPath)
    ) {
      return true;
    }
    return false;
  }

  async function waitAndClickGeminiSend(inp = null, timeoutMs = 6000, guardFn = null) {
    if (SITE !== 'gemini') return clickSendButton();
    const canProceed = () => !selfDestructIfOrphaned() && (typeof guardFn !== 'function' || Boolean(guardFn()));
    if (!canProceed()) return false;
    const targetInp = inp || findPromptInput();
    const initialText = String(targetInp?.value ?? targetInp?.textContent ?? '').trim();
    const didSubmit = clickedBtn => {
      if (isModelStreaming()) return true;
      if (clickedBtn && !clickedBtn.isConnected) return true;
      const curInp = targetInp && targetInp.isConnected ? targetInp : findPromptInput();
      if (!curInp) return true;
      const cur = String(curInp.value ?? curInp.textContent ?? '').trim();
      if (cur.length === 0) return true;
      if (initialText.length > 0 && cur !== initialText) return true;
      return false;
    };

    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    let clicks = 0;
    while (Date.now() < deadline && clicks < 3) {
      if (!canProceed()) return false;
      const btn = findGeminiSendButton({ allowStructural: attempt >= 3 });
      if (btn) {
        // Live Gemini Web mounts [data-test-id="send-button-container"] with an Angular enter animation
        // (`ng-animating`). Wait briefly for the enter animation to finish before clicking so clicks aren't dropped!
        const animating = Boolean(btn.closest('.ng-animating'));
        if (animating && attempt < 6) {
          attempt++;
          await sleepMs(140);
          continue;
        }
        if (!canProceed()) return false;
        clicks++;
        btn.click();
        // Verify submission over 850ms: if .ql-editor clears, send button unmounts, or streaming starts, return immediately!
        const verified = await waitForCondition(() => !canProceed() || didSubmit(btn), 850, 120);
        if (!canProceed()) return false;
        if (verified) return true;
        // Click was swallowed (e.g., Quill still syncing ngModel): re-dispatch input event once before next click
        const curInp = targetInp && targetInp.isConnected ? targetInp : findPromptInput();
        if (curInp && !isModelStreaming() && canProceed()) {
          curInp.focus();
          try {
            curInp.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: '' }));
          } catch {
            curInp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          }
        }
      }
      attempt++;
      await sleepMs(180);
    }

    // Final fallback: Enter key inside the focused composer (only if text is still stranded)
    const curInp = targetInp && targetInp.isConnected ? targetInp : findPromptInput();
    if (curInp && !isModelStreaming() && canProceed() && !didSubmit(null)) {
      curInp.focus();
      curInp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      const verified = await waitForCondition(() => !canProceed() || didSubmit(null), 600, 120);
      return Boolean(verified && canProceed());
    }
    return canProceed();
  }

  function findPromptInput() {
    if (SITE === 'aistudio') {
      const selectors = [
        'textarea[formcontrolname="promptText"]',
        'ms-prompt-box textarea',
        'ms-autosize-textarea textarea',
        'textarea[aria-label*="Enter a prompt" i]',
        'textarea[aria-label*="Type something" i]',
        'textarea[aria-label*="prompt" i]',
        'textarea[placeholder*="Start typing" i]',
        'footer textarea',
        'textarea',
      ];
      for (const sel of selectors) {
        const list = [...document.querySelectorAll(sel)].filter(
          el =>
            isVisible(el) &&
            !el.disabled &&
            !el.closest(
              '#agentdock-bridge-host, ms-system-instructions, ms-sliding-right-panel, .ms-sliding-right-panel-dialog, mat-dialog-container, ms-edit-function-declarations-dialog'
            )
        );
        if (list.length > 0) return list[list.length - 1];
      }
      return findStructuralBottomComposerInput();
    }

    const geminiSelectors = [
      'input-area-v2 rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea .ql-editor[contenteditable="true"]',
      '.ql-editor[contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      '[contenteditable="true"][aria-label*="Gemini" i]',
      '[contenteditable="true"][aria-label*="提示"]',
      'textarea',
    ];
    for (const sel of geminiSelectors) {
      const list = [...document.querySelectorAll(sel)].filter(
        el => isVisible(el) && !el.disabled && !el.closest('#agentdock-bridge-host, [role="dialog"], skill-editor')
      );
      if (list.length > 0) return list[list.length - 1];
    }
    return findStructuralBottomComposerInput();
  }

  function setInputValue(el, text) {
    if (!el) return false;
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      // Avoid document.execCommand('insertText') on multi-line or large payloads: Blink splits on \n and fires thousands of synchronous reflows.
      let usedExec = false;
      if (!text.includes('\n') && text.length <= 512) {
        try {
          el.select();
          usedExec = document.execCommand('insertText', false, text) && el.value === text;
        } catch {}
      }
      if (!usedExec) {
        if (setter) setter.call(el, text);
        else el.value = text;
      }
      try {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, composed: true, key: ' ' }));
      return true;
    }
    if (el.isContentEditable) {
      let usedExec = false;
      if (!text.includes('\n') && text.length <= 512) {
        try {
          const selection = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          selection.removeAllRanges();
          selection.addRange(range);
          usedExec = document.execCommand('insertText', false, text) && (el.textContent || '').includes(text.slice(0, 24));
        } catch {}
      }
      if (!usedExec) {
        // Build native Quill <p> paragraphs in a single DocumentFragment so Gemini's Quill editor
        // immediately recognizes multi-line <agentdock_result> content and mounts has-input Send button cleanly.
        if (el.classList.contains('ql-editor')) {
          const frag = document.createDocumentFragment();
          const lines = String(text).split(/\r?\n/);
          for (const line of lines) {
            const p = document.createElement('p');
            if (line) p.textContent = line;
            else p.appendChild(document.createElement('br'));
            frag.appendChild(p);
          }
          el.replaceChildren(frag);
          el.classList.remove('ql-blank');
        } else {
          el.textContent = text;
        }
      }
      try {
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste', data: text }));
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return true;
    }
    return false;
  }

  function clickSendButton() {
    if (SITE === 'aistudio') {
      const selectors = [
        'ms-run-button button:not([disabled]):not([aria-disabled="true"]):not(.showing-add)',
        'button[aria-label="Run" i]:not([disabled]):not([aria-disabled="true"])',
        'button[aria-label*="Run" i]:not([disabled]):not([aria-disabled="true"]):not(.showing-add)',
        'button.run-button:not([disabled]):not([aria-disabled="true"]):not(.showing-add)',
      ];
      for (const sel of selectors) {
        const candidates = document.querySelectorAll(sel);
        for (const btn of candidates) {
          const label = (btn.textContent || '').trim();
          if (isVisible(btn) && btn.getAttribute('aria-disabled') !== 'true' && !/^\s*add\b/i.test(label) && !/^stop$/i.test(label)) {
            btn.click();
            return true;
          }
        }
      }
      const fallbackBtn = findSendButtonStructuralFallback();
      if (fallbackBtn) {
        fallbackBtn.click();
        return true;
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

    const btn = findGeminiSendButton({ allowStructural: true });
    if (btn) {
      btn.click();
      return true;
    }
    const input = findPromptInput();
    if (input && !isModelStreaming()) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      return true;
    }
    return false;
  }

  function isInsideUserTurn(el) {
    if (!el) return false;
    if (el.closest('textarea, input, [contenteditable="true"], #agentdock-bridge-host, ms-system-instructions, ms-sliding-right-panel')) return true;
    const turn = el.closest(
      '[data-turn-role="User"], .chat-turn-container.user, .user-prompt-container, user-query, .query-content, [class*="user-turn" i]'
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

  function isGeminiNativeMcpOnlyChat() {
    if (SITE !== 'gemini') return false;
    const queries = [...document.querySelectorAll('user-query')];
    if (queries.length === 0) return false;
    const hasNativeChip = queries.some(q =>
      Boolean(
        q.querySelector(
          'span[data-mention-tool-name^="custom_mcp__"], span[data-at-mention-chip="true"][data-mention-tool-name*="custom_mcp"]'
        )
      )
    );
    if (!hasNativeChip) return false;
    const hasDirectSkillChip = queries.some(
      q =>
        Boolean(
          q.querySelector(
            '[data-doc-chip-title*="agentdock-本机直连" i], [data-chip-raw-text*="agentdock-本机直连" i]'
          )
        ) ||
        (q.textContent || '').toLowerCase().includes('agentdock-本机直连') ||
        (q.textContent || '').includes('【本机协作格式约定】')
    );
    return !hasDirectSkillChip;
  }

  function scanForToolCalls(bootstrapOnly = false) {
    if (selfDestructIfOrphaned()) return;
    if (!bootstrapOnly && !isCurrentPageEligible()) return;
    if (!bootstrapOnly && Date.now() < state.navBootstrappedUntil) return;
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

    // Detect if the user sent a brand-new real message (not an <agentdock_result> auto-reply):
    // automatically reset consecutive auto-step counter & lift cap-induced pause regardless of how they sent it!
    const allUserTurns = [...document.querySelectorAll('[data-turn-role="User"], user-query')];
    const realUserTurns = allUserTurns.filter(
      el => !String(el.textContent || '').includes('<agentdock_result')
    ).length;
    if (bootstrapOnly) {
      state.lastRealUserTurnCount = realUserTurns;
    } else if (realUserTurns > state.lastRealUserTurnCount) {
      state.lastRealUserTurnCount = realUserTurns;
      state.autoSteps = 0;
      state.repeatSignature = '';
      state.repeatStreak = 0;
      state.geminiStuckRecoveryCount = 0;
      if (state.halted && (state.haltReason === 'cap' || state.haltReason === 'loop')) {
        state.halted = false;
        state.haltReason = '';
      }
      if (state.pendingQueue.length > 0) {
        state.pendingQueue = [];
      }
    }

    // Only execute fenced tool calls from the VERY LAST model response turn (and NEVER if a user turn follows it).
    // Prevents re-executing abandoned historical code blocks after switching chats in SPA navigation!
    const allModelTurns = [...document.querySelectorAll(
      SITE === 'aistudio' ? '[data-turn-role="Model"]' : 'model-response, .response-container, [data-test-id="model-response"]'
    )];
    const lastModelTurn = allModelTurns.length > 0 ? allModelTurns[allModelTurns.length - 1] : null;
    const lastUserTurn = allUserTurns.length > 0 ? allUserTurns[allUserTurns.length - 1] : null;
    const hasUserAfterLastModel = Boolean(
      lastModelTurn &&
      lastUserTurn &&
      (lastModelTurn.compareDocumentPosition(lastUserTurn) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
    const nativeMcpOnlyChat = !bootstrapOnly && isGeminiNativeMcpOnlyChat();

    const batchFencedCalls = [];
    const batchFencedHashes = [];
    let batchSourceEl = null;
    for (const codeEl of codeNodes) {
      if (isInsideUserTurn(codeEl)) continue;
      // Skip AI Studio native function-call argument blocks and private Thought accordion drafts (both AI Studio & Gemini Web)!
      if (
        codeEl.closest(
          'ms-function-call-chunk, ms-applet-function-call-chunk, ms-thought-chunk, .thought-container, model-thoughts, .thoughts-container, .thoughts-content, [data-test-id*="thought" i]'
        )
      ) continue;
      // Prefer outer ms-code-block / code-block over inner <pre> so language header (.title-text) is visible inside blockContainer
      const blockContainer = codeEl.closest('ms-code-block, code-block') || codeEl.closest('pre') || codeEl;
      const preEl = codeEl.closest('pre') || blockContainer;
      const langHint = `${codeEl.className || ''} ${preEl.className || ''} ${blockContainer.className || ''} ${blockContainer.getAttribute('language') || ''} ${blockContainer.getAttribute('data-test-language') || ''}`.toLowerCase();
      const headerText = (
        blockContainer.querySelector(
          '.title-text, mat-panel-title, .mat-expansion-panel-header-title, .code-block-decoration, .header, header, .language'
        )?.textContent ||
        blockContainer.parentElement?.querySelector('.code-block-decoration, .header, header, .language')?.textContent ||
        ''
      ).toLowerCase();
      const raw = (codeEl.textContent || '').trim();

      const hasLangTag =
        langHint.includes('agentdock-tool') ||
        headerText.includes('agentdock-tool');
      const looksLikeJson = (raw.startsWith('{') || raw.startsWith('[')) && raw.includes('"tool"');
      if (!hasLangTag && !looksLikeJson) continue;
      const calls = parseToolBlockJson(raw);
      if (!calls) continue;
      if (!hasLangTag && !raw.includes('"arguments"')) {
        // Gemini Web renders unknown fenced languages as generic "代码段".
        // Accept zero-arg calls like {"tool":"agentdock_context"} ONLY if every tool is a known AgentDock tool.
        const allKnown = state.knownTools.size > 0 && calls.every(c => state.knownTools.has(c.tool));
        if (!allKnown) continue;
      }

      const hash = `fenced-${stableHash(raw)}`;
      if (hasSeenOnNode(blockContainer, hash)) continue;
      markSeenOnNode(blockContainer, hash);

      if (bootstrapOnly) continue;
      // Never re-execute blocks in older turns or after a newer user message has already been sent!
      if (lastModelTurn && (!lastModelTurn.contains(codeEl) || hasUserAfterLastModel)) continue;
      // Pure native @Agentdock conversations must NEVER be polluted by stray untagged JSON code blocks.
      if (nativeMcpOnlyChat && !hasLangTag) continue;

      batchFencedCalls.push(...calls);
      batchFencedHashes.push(hash);
      batchSourceEl = lastModelTurn || blockContainer;
    }
    if (batchFencedCalls.length > 0) {
      const batchId = `${batchFencedHashes[0]}-${state.nextItemSeq++}`;
      state.pendingQueue.push({
        id: batchId,
        kind: 'fenced',
        calls: batchFencedCalls,
        sourceEl: batchSourceEl,
        originPath: location.pathname,
        originNavGen: state.navGeneration,
      });
      added++;
    }

    // Detect AI Studio native Function Call cards waiting for a response.
    // IMPORTANT: Do NOT skip unanswered ms-function-call-chunk cards on bootstrapOnly (answered historical cards already have non-empty responseInput.value),
    // and batch ALL unanswered sibling cards into ONE atomic item so we fill all responses and click `Send` ONLY on the LAST card
    // (clicking `Send` on a non-last card in AI Studio triggers `fPh`, which deletes subsequent parallel cards!).
    if (SITE === 'aistudio' && !bootstrapOnly) {
      const fnContainers = document.querySelectorAll('ms-function-call-chunk, ms-applet-function-call-chunk');
      const batchCalls = [];
      let reopenedEditMode = false;

      for (const box of fnContainers) {
        if (isInsideUserTurn(box)) continue;
        const responseInput = box.querySelector(
          '.function-response-input input, ms-input-field input, form.input-form input[aria-label*="function response" i], form.input-form input[placeholder*="function response" i], form.input-form input, form.input-form textarea'
        );
        if (!responseInput) continue;
        const currentVal = (responseInput.value ?? responseInput.textContent ?? '').trim();
        if (currentVal && currentVal !== '{}' && currentVal !== '{\n}') continue;

        // If user accidentally clicked `[✓]` ("Stop editing") on an unanswered card, re-enable edit mode first
        if (responseInput.disabled) {
          const turnWrap = box.closest('.chat-turn-container, ms-chat-turn') || box.parentElement;
          const editToggle = turnWrap?.querySelector('button[aria-label="Edit"]');
          if (editToggle && !editToggle.disabled) {
            editToggle.click();
            reopenedEditMode = true;
          }
          continue;
        }
        if (!responseInput.isConnected || window.getComputedStyle(responseInput).display === 'none') continue;

        const titleEl = box.querySelector('ms-code-block .title-text, mat-panel-title .title-text, .mat-expansion-panel-header-title .title-text, .title-text');
        let toolName = (titleEl?.textContent || '').trim();
        if (!toolName) {
          const text = box.textContent || '';
          const nameMatch = text.match(/([a-z][a-z0-9_]{2,60})\s*\(/i);
          if (nameMatch) toolName = nameMatch[1];
        }
        if (!toolName || PLACEHOLDER_TOOLS.has(toolName)) continue;

        let args = {};
        const argsCodeEl = box.querySelector('ms-code-block pre code, .mat-expansion-panel-body pre code, pre code, ms-code-block code');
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

        batchCalls.push({
          tool: toolName,
          arguments: args,
          responseInput,
          container: box,
        });
      }

      if (reopenedEditMode) {
        setTimeout(() => scanForToolCalls(false), 260);
      }

      if (batchCalls.length > 0) {
        const batchHash = `fnbatch-${stableHash(batchCalls.map(c => c.tool).join('+'))}`;
        state.pendingQueue.push({
          id: `${batchHash}-${state.nextItemSeq++}`,
          kind: 'function-call',
          calls: batchCalls,
          responseInput: batchCalls[batchCalls.length - 1].responseInput,
          container: batchCalls[batchCalls.length - 1].container,
        });
        added++;
      }
    }

    if (added > 0) {
      compactBridgeNodes();
      renderHud();
      if (state.autoRun && !state.halted && !state.busy) {
        void processNextPending(true);
      }
    }
  }

  async function executePendingItem(item, isAuto = false) {
    if (state.busy) return;
    const callSig = JSON.stringify(item.calls.map(c => ({ tool: c.tool, args: c.arguments })));
    if (isAuto && state.maxAutoSteps > 0 && state.autoSteps >= state.maxAutoSteps) {
      state.halted = true;
      state.haltReason = 'cap';
      state.statusText = `已达到自定义步数上限 (${state.maxAutoSteps})，已暂停（${state.pendingQueue.length} 个待执行）。点「▶ 继续执行」可接着跑，或到扩展设置把上限设为 0（无上限）。`;
      renderHud();
      return;
    }
    if (isAuto && state.repeatStreak >= 5 && state.repeatSignature.startsWith(`${callSig}=>`)) {
      state.halted = true;
      state.haltReason = 'loop';
      state.statusText = `检测到连续 5 次完全相同的工具调用与返回（疑似死循环），已自动保护暂停。点「▶ 继续执行」可强制重试。`;
      renderHud();
      return;
    }

    startBusyState(item.calls.map(c => c.tool).join(' + '), item.id);
    const startedPath = item.originPath || location.pathname;
    const startedNavGen = typeof item.originNavGen === 'number' ? item.originNavGen : state.navGeneration;
    const sourceEl = item.sourceEl || null;
    const isStillSameChat = () =>
      !selfDestructIfOrphaned() &&
      !state.halted &&
      state.navGeneration === startedNavGen &&
      isSameConversationPath(startedPath, location.pathname) &&
      (!sourceEl || sourceEl.isConnected);
    state.statusText = `正在执行 ${item.calls.map(c => c.tool).join(', ')}...`;
    renderHud();

    let submittedToChat = false;
    try {
      const results = [];
      for (const call of item.calls) {
        if (!isStillSameChat()) break;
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
          responseInput: call.responseInput || item.responseInput,
          container: call.container || item.container,
        });
      }

      // CRITICAL: If the user switched to another chat or opened New Chat while CALL_TOOL was running,
      // NEVER write <agentdock_result> into the new composer or click Send (prevents hijacking / creating garbage chats!).
      if (!isStillSameChat() || results.length !== item.calls.length) {
        state.pendingQueue = state.pendingQueue.filter(p => p.id !== item.id);
        await refreshContentState();
        state.statusText = '后台工具已完成，但你已切换对话或暂停，已取消自动回传以防污染新窗口。';
        return;
      }

      const liveFnCards =
        item.kind === 'function-call'
          ? results.filter(r => r.responseInput && document.contains(r.responseInput))
          : [];

      if (item.kind === 'function-call' && liveFnCards.length > 0) {
        // Fill EVERY parallel Function Call card's <input> first (compact single-line JSON for <input type="text">).
        for (const card of liveFnCards) {
          if (card.responseInput.disabled) {
            const turnWrap = card.container?.closest('.chat-turn-container, ms-chat-turn') || card.container?.parentElement;
            turnWrap?.querySelector('button[aria-label="Edit"]')?.click();
            await sleepMs(120);
          }
          card.payload = JSON.stringify({ ok: card.ok, result: card.output });
          setInputValue(card.responseInput, card.payload);
        }

        if (state.autoSubmit) {
          // Each ms-function-call-chunk pipes valueChanges through debounceTime(300) -> E6() before committing to entities() and enabling its Send button.
          // Wait until ALL cards in the batch have enabled Send buttons, then click Send ONLY on the LAST card (`this.ia() === true`),
          // because clicking Send on an earlier card triggers AI Studio's `fPh` which deletes all subsequent parallel cards!
          const findCardSubmitBtn = card => {
            const form = card.container?.querySelector('form.input-form') || card.container;
            return (
              form?.querySelector(
                'button[type="submit"], button[aria-label*="Submit" i], button[aria-label*="Send" i], button:not([aria-expanded])'
              ) || null
            );
          };
          const isBtnReady = btn =>
            Boolean(
              btn &&
              btn.isConnected &&
              window.getComputedStyle(btn).display !== 'none' &&
              !btn.disabled &&
              btn.getAttribute('aria-disabled') !== 'true'
            );

          const trySubmitFnBatch = attempt => {
            if (!isStillSameChat()) return;
            const btns = liveFnCards.map(findCardSubmitBtn);
            const allReady = btns.every(isBtnReady);
            const lastBtn = btns[btns.length - 1];

            if (allReady && lastBtn) {
              lastBtn.click();
              return;
            }
            if (attempt === 5) {
              let retried = false;
              liveFnCards.forEach((card, idx) => {
                if (!isBtnReady(btns[idx]) && document.contains(card.responseInput)) {
                  setInputValue(card.responseInput, card.payload);
                  retried = true;
                }
              });
              if (retried) {
                setTimeout(() => trySubmitFnBatch(attempt + 1), 380);
                return;
              }
            }
            if (attempt < 12) {
              setTimeout(() => trySubmitFnBatch(attempt + 1), 180);
            } else if (isBtnReady(lastBtn)) {
              // Final fallback: if last card is ready, submit it
              lastBtn.click();
            }
          };
          setTimeout(() => trySubmitFnBatch(0), 380);
          submittedToChat = true;
        }
      } else {
        const replyBlock = results
          .map(
            r =>
              `<agentdock_result tool="${r.tool}" ok="${r.ok}" elapsed_ms="${r.elapsedMs}">\n${r.output}\n</agentdock_result>`
          )
          .join('\n\n');

        const input = findPromptInput();
        if (input && isStillSameChat()) {
          setInputValue(input, replyBlock);
          if (state.autoSubmit) {
            if (SITE === 'aistudio') {
              // Wait for AI Studio's ms-run-button to flip from "Add +" (.showing-add) / aria-disabled="true" to active "Run"
              const tryRunAiStudio = attempt => {
                if (!isStillSameChat()) return;
                const runBtns = document.querySelectorAll(
                  'ms-run-button button:not([disabled]):not([aria-disabled="true"]):not(.showing-add), button[aria-label="Run" i]:not([disabled]):not([aria-disabled="true"]):not(.showing-add)'
                );
                for (const btn of runBtns) {
                  const lbl = (btn.textContent || '').trim();
                  if (isVisible(btn) && btn.getAttribute('aria-disabled') !== 'true' && !/^\s*add\b/i.test(lbl) && !/^stop$/i.test(lbl)) {
                    btn.click();
                    return;
                  }
                }
                if (attempt >= 3) {
                  const fb = findSendButtonStructuralFallback();
                  if (fb) {
                    fb.click();
                    return;
                  }
                }
                if (attempt < 14) {
                  setTimeout(() => tryRunAiStudio(attempt + 1), 120);
                } else if (isStillSameChat()) {
                  clickSendButton();
                }
              };
              setTimeout(() => tryRunAiStudio(0), 180);
            } else {
              // Wait for Gemini Web's Send button (arrow_upward / 发送 / Send) while strictly locked to the originating chat!
              setTimeout(() => {
                if (!isStillSameChat()) return;
                void waitAndClickGeminiSend(input, 6000, isStillSameChat);
              }, 220);
            }
            submittedToChat = true;
          }
        } else if (isStillSameChat()) {
          await navigator.clipboard.writeText(replyBlock);
          state.statusText = '未找到输入框，执行结果已复制到剪贴板！';
        }
      }

      if (isAuto) {
        state.autoSteps++;
        const outSig = results.map(r => `${r.ok}:${String(r.output || '').slice(0, 140)}`).join('|');
        const fullSig = `${callSig}=>${outSig}`;
        if (fullSig === state.repeatSignature) state.repeatStreak++;
        else {
          state.repeatSignature = fullSig;
          state.repeatStreak = 1;
        }
      }
      state.pendingQueue = state.pendingQueue.filter(p => p.id !== item.id);
      await refreshContentState();
      state.statusText = `已完成 ${item.calls.map(c => c.tool).join(', ')}`;
    } catch (err) {
      state.statusText = `执行失败：${err.message}`;
    } finally {
      stopBusyState();
      renderHud();
      // Drain remaining queued calls only when we did NOT just trigger a new model turn (avoid colliding with streaming!)
      const justSubmittedFencedTurn = item.kind === 'fenced' && state.autoSubmit && submittedToChat;
      const underCap = state.maxAutoSteps === 0 || state.autoSteps < state.maxAutoSteps;
      if (
        !justSubmittedFencedTurn &&
        isAuto &&
        state.autoRun &&
        !state.halted &&
        state.pendingQueue.length > 0 &&
        underCap &&
        isStillSameChat()
      ) {
        setTimeout(() => void processNextPending(true), 450);
      }
    }
  }

  async function processNextPending(isAuto = false) {
    if (state.busy || state.pendingQueue.length === 0) return;
    await executePendingItem(state.pendingQueue[0], isAuto);
  }

  function resumeAutoRun() {
    state.halted = false;
    state.haltReason = '';
    state.autoSteps = 0;
    state.repeatSignature = '';
    state.repeatStreak = 0;
    state.geminiStuckRecoveryCount = 0;
    state.geminiRecoveryLimitHit = false;
    state.geminiLastSnapshotHash = '';
    state.lastGeminiRecoverAt = 0;
    state.statusText = state.pendingQueue.length > 0
      ? `已恢复自动执行，正在继续处理 ${state.pendingQueue.length} 个待执行工具...`
      : '已恢复自动执行并重置计数。';
    renderHud();
    if (state.autoRun && state.pendingQueue.length > 0) void processNextPending(true);
  }

  // A genuine (user-typed) new message starts a fresh task turn:
  // reset step/loop counters, lift cap/loop pauses and drop stale queued blocks from older turns.
  // Manual emergency stop (`haltReason === 'manual'`) stays paused until user clicks Resume.
  function handleGenuineUserSend({ allowEmpty = false } = {}) {
    if (!allowEmpty) {
      const inp = findPromptInput();
      const val = String(inp?.value ?? inp?.textContent ?? '').trim();
      if (!val || val.includes('<agentdock_result')) return;
    }
    const hadStale = state.pendingQueue.length;
    state.autoSteps = 0;
    state.repeatSignature = '';
    state.repeatStreak = 0;
    state.geminiStuckRecoveryCount = 0;
    state.geminiRecoveryLimitHit = false;
    state.geminiLastSnapshotHash = '';
    state.lastGeminiRecoverAt = 0;
    state.pendingQueue = [];
    if (state.halted && (state.haltReason === 'cap' || state.haltReason === 'loop')) {
      state.halted = false;
      state.haltReason = '';
    }
    if (hadStale) state.statusText = `检测到你发送了新消息：已重置计数并清理 ${hadStale} 个旧的待执行块。`;
    renderHud();
  }

  const USER_SEND_BUTTON_SELECTOR =
    SITE === 'aistudio'
      ? 'ms-run-button button, button[aria-label="Run" i], button[aria-label*="Rerun" i], button[aria-label*="重新运行"]'
      : 'gem-icon-button.send-button button, button[aria-label*="Send" i], button[aria-label*="发送"], button.send-button';
  document.addEventListener(
    'click',
    e => {
      if (!e.isTrusted) return;
      const btn = e.target?.closest?.(USER_SEND_BUTTON_SELECTOR);
      if (!btn || btn.closest('#agentdock-bridge-host')) return;
      const isRerun = /rerun|重新运行/i.test(btn.getAttribute('aria-label') || '');
      handleGenuineUserSend({ allowEmpty: isRerun });
    },
    { capture: true, signal: lifecycleAc.signal }
  );
  document.addEventListener(
    'keydown',
    e => {
      if (!e.isTrusted || e.key !== 'Enter' || e.isComposing) return;
      if (SITE === 'aistudio' ? !(e.ctrlKey || e.metaKey) : e.shiftKey) return;
      const inp = findPromptInput();
      if (!inp || !(e.target === inp || inp.contains(e.target))) return;
      handleGenuineUserSend();
    },
    { capture: true, signal: lifecycleAc.signal }
  );

  async function refreshContentState() {
    try {
      const res = await sendBg({ type: 'GET_CONTENT_STATE' });
      state.hasToken = Boolean(res.config?.hasToken);
      state.autoRun = Boolean(res.config?.autoRun);
      state.autoSubmit = res.config?.autoSubmit !== false;
      state.autoAttachAiStudio = res.config?.autoAttachAiStudio !== false;
      state.autoApproveGeminiMcp = res.config?.autoApproveGeminiMcp !== false;
      state.autoRecoverGeminiHang = Boolean(res.config?.autoRecoverGeminiHang);
      const rawCap = Number(res.config?.maxAutoSteps);
      state.maxAutoSteps = Number.isFinite(rawCap) && rawCap >= 0 ? Math.floor(rawCap) : 0;
      state.toolCount = res.toolCount || 0;
      state.selectedToolCount = res.selectedToolCount || 0;
      if (Array.isArray(res.toolNames) && res.toolNames.length > 0) {
        state.knownTools = new Set(res.toolNames);
      }
      state.history = res.history || [];
      if (res.health?.ok) {
        state.connected = true;
        state.version = res.health.version || '';
      }
    } catch {
      // Ignore transient errors
    }
    if (SITE === 'aistudio') {
      state.aiStudioBridgeMode = isAiStudioBridgeReady() ? 'system' : isAiStudioNativeFcOn() ? 'native' : '';
      state.aiStudioFnActive = isAiStudioFunctionCallingActive();
      if (state.aiStudioBridgeMode === 'system' && state.aiStudioVerifiedCount === 0) {
        state.aiStudioVerifiedCount = state.selectedToolCount || state.toolCount;
      }
    }
  }

  function sleepMs(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function waitForCondition(fn, timeoutMs = 2500, intervalMs = 100) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = fn();
      if (val) return val;
      await sleepMs(intervalMs);
    }
    return fn();
  }

  // Matches all OS variants: [AgentDock Local Windows|Linux|macOS Bridge]
  const AI_STUDIO_BRIDGE_MARKER = '[AgentDock Local ';
  const AI_STUDIO_NON_PLAYGROUND_PATH_RE =
    /^\/(?:app\/)?(?:live|library|apps|build|api-keys|apikey|docs|documentation|usage|billing|spend|logs|datasets|rate-limit|projects|files|storage|settings|plan_information|tuning|tuned|prompts\/history)(?:\/|$)/i;
  const GEMINI_NON_BRIDGE_PATH_RE =
    /^\/(?:u\/\d+\/)?(?:share|scheduled|saved-info|faq|updates|policies|about|customize\/connectors)(?:\/|$)/i;

  function getAiStudioToolControls() {
    return {
      sysCardBtn: document.querySelector(
        'button.system-instructions-card, button[data-test-system-instructions-card], ms-system-instructions-panel button, button[aria-label="System instructions"], button[aria-label*="系统指令"]'
      ),
      fnSwitch: document.querySelector(
        'ms-run-settings-slide-toggle[toggleclass="function-calling-toggle"] button[role="switch"], button[role="switch"][aria-label="Function calling"], button[role="switch"][aria-label*="函数调用"]'
      ),
      editBtn: document.querySelector(
        'button.edit-function-declarations-button, button[aria-label="Edit function declarations"]'
      ),
      blockers: [
        document.querySelector(
          'button[role="switch"][aria-label="Grounding with Google Search"], ms-run-settings-slide-toggle[toggleclass="search-as-a-tool-toggle"] button[role="switch"]'
        ),
        document.querySelector(
          'button[role="switch"][aria-label="Browse the url context"], ms-browse-as-a-tool button[role="switch"]'
        ),
        document.querySelector(
          'button[role="switch"][aria-label="Code execution"], ms-run-settings-slide-toggle[toggleclass="code-execution-toggle"] button[role="switch"]'
        ),
      ].filter(Boolean),
      removeChips: [
        document.querySelector('button[aria-label="Remove Grounding with Google Search"]'),
        document.querySelector('button[aria-label="Remove URL context"]'),
        document.querySelector('button[aria-label="Remove Code execution"]'),
      ].filter(Boolean),
    };
  }

  function getAiStudioModelMeta() {
    const modelNameEl = document.querySelector('ms-model-selector [data-test-id="model-name"]');
    const modelTitleEl = document.querySelector('ms-model-selector .model-card-body .title, ms-model-selector .title, ms-model-selector');
    return {
      modelId: (modelNameEl?.textContent || '').replace(/\s+/g, ' ').trim(),
      modelTitle: (modelTitleEl?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140),
    };
  }

  function getAiStudioEligibility() {
    if (SITE !== 'aistudio') return { eligible: true, category: 'gemini' };
    if (AI_STUDIO_NON_PLAYGROUND_PATH_RE.test(location.pathname || '/')) {
      return { eligible: false, category: 'non-playground' };
    }

    let urlModel = '';
    try {
      urlModel = new URLSearchParams(location.search || '').get('model') || '';
    } catch {}
    const { modelId, modelTitle } = getAiStudioModelMeta();
    const combinedModel = `${modelId} ${urlModel} ${modelTitle}`.toLowerCase();

    if (/\bdeep[-_\s]?research\b/i.test(combinedModel)) {
      return { eligible: false, category: 'deep-research' };
    }
    if (/\bantigravity[-_\s]?(?:preview|agent)\b/i.test(combinedModel)) {
      return { eligible: false, category: 'cloud-agent' };
    }
    if (/\bnano[-_\s]?banana\b|(?:^|[-_\s])image(?:s|n)?(?:\b|[-_\d])|\bimagen\b/i.test(combinedModel)) {
      return { eligible: false, category: 'image-gen' };
    }
    if (/\bgenie(?:[-_\s]?\d|\b)|\bgemini[-_\s]?omni\b|\bveo(?:[-_\s]?\d|\b)/i.test(combinedModel)) {
      return { eligible: false, category: 'video-world' };
    }
    if (/(?:^|[-_\s])tts(?:\b|[-_\d])|\btranscribe\b|(?:^|[-_\s])live(?:\b|[-_\d])|\blyria\b/i.test(combinedModel)) {
      return { eligible: false, category: 'audio-music-live' };
    }
    if (/\bgemini[-_\s]?decision\b|\bembedding\b|\brobotics[-_\s]?er[^\n]*streaming\b/i.test(combinedModel)) {
      return { eligible: false, category: 'specialized' };
    }

    const promptInp = document.querySelector('textarea[formcontrolname="promptText"], ms-prompt-box textarea, footer textarea');
    const ph = promptInp?.getAttribute('placeholder') || '';
    if (/what our agents can do/i.test(ph)) {
      return { eligible: false, category: 'cloud-agent' };
    }

    const { sysCardBtn } = getAiStudioToolControls();
    if (sysCardBtn && !isAiStudioNativeFcOn()) {
      const sysDisabled =
        Boolean(sysCardBtn.disabled) ||
        sysCardBtn.hasAttribute('disabled') ||
        sysCardBtn.getAttribute('aria-disabled') === 'true' ||
        /not supported for this model|不支持此模型|不适用于此模型/i.test(sysCardBtn.textContent || '');
      if (sysDisabled) {
        return { eligible: false, category: 'system-instructions-unsupported' };
      }
    }

    return { eligible: true, category: 'chat' };
  }

  function isCurrentPageEligible() {
    if (SITE === 'aistudio') return getAiStudioEligibility().eligible;
    if (GEMINI_NON_BRIDGE_PATH_RE.test(location.pathname || '/')) return false;
    return true;
  }

  function isAiStudioNativeFcOn() {
    if (SITE !== 'aistudio') return false;
    const { fnSwitch } = getAiStudioToolControls();
    if (fnSwitch && fnSwitch.getAttribute('aria-checked') === 'true') return true;
    const chipNames = [...document.querySelectorAll('ms-horizontal-scroll.enabled-tool-container .tool-name, .enabled-tool .tool-name')];
    return chipNames.some(el => /function\s*calling/i.test(el.textContent || ''));
  }

  function isAiStudioSystemBridgeActive() {
    if (SITE !== 'aistudio') return false;
    const { sysCardBtn } = getAiStudioToolControls();
    if (sysCardBtn && /AgentDock/i.test(sysCardBtn.textContent || '')) return true;
    const openTa = document.querySelector(
      'ms-system-instructions textarea, textarea[aria-label="System instructions"], textarea[aria-label*="系统指令"]'
    );
    if (openTa && /AgentDock/i.test(openTa.value || '')) return true;
    return false;
  }

  function isAiStudioBridgeReady() {
    if (SITE !== 'aistudio') return true;
    return isAiStudioSystemBridgeActive() && !isAiStudioNativeFcOn();
  }

  function isAiStudioFunctionCallingActive() {
    if (SITE !== 'aistudio') return false;
    return isAiStudioBridgeReady() || isAiStudioNativeFcOn();
  }

  function isAiStudioEmptyNewChat() {
    if (SITE !== 'aistudio') return false;
    const hasTurns = Boolean(document.querySelector('ms-chat-turn, [data-turn-role="Model"], [data-turn-role="User"]'));
    if (hasTurns) return false;
    return (
      /\/prompts\/new_chat\b/i.test(location.pathname) ||
      /^\/(?:app\/?)?$/i.test(location.pathname) ||
      /^\/(?:app\/)?prompts\/?$/i.test(location.pathname)
    );
  }

  function findCodeEditorTextarea(dialog) {
    if (!dialog) return null;
    const specific = dialog.querySelector('ms-tab[label="Code Editor"] ms-text-editor textarea');
    if (specific && isVisible(specific)) return specific;
    const fallback = dialog.querySelector('ms-text-editor textarea');
    if (fallback && isVisible(fallback)) return fallback;
    return null;
  }

  async function writeAngularTextarea(ta, text, verifyFn = null) {
    if (!ta) return { ok: false, wasReadonly: true, dirty: false, len: 0 };

    // 1. Click & focus <textarea> so Angular removes any `readonly` lock and activates ngModel binding
    const unlockAndFocus = () => {
      try { ta.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); } catch {}
      try { ta.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true })); } catch {}
      try { ta.click(); } catch {}
      try { ta.focus(); } catch {}
    };

    unlockAndFocus();
    const unlocked = await waitForCondition(
      () => !ta.readOnly && !ta.hasAttribute('readonly'),
      1200,
      40
    );
    const wasReadonly = !unlocked;
    if (wasReadonly) {
      ta.readOnly = false;
      ta.removeAttribute('readonly');
    }

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    const prefixSample = text.slice(0, Math.min(32, text.length));
    const isAccepted = () =>
      typeof verifyFn === 'function'
        ? Boolean(verifyFn(ta.value))
        : ta.value.includes(prefixSample) && Math.abs(ta.value.length - text.length) <= 64;

    // Strategy 1 (Primary): Native prototype value setter + ONE single InputEvent('input').
    // Never call document.execCommand('insertText') on multi-line payloads, which splits on \n
    // and fires hundreds of synchronous `input` + `cdkTextareaAutosize` layout reflows!
    unlockAndFocus();
    if (setter) setter.call(ta, text);
    else ta.value = text;
    try {
      ta.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          inputType: 'insertFromPaste',
          data: text,
        })
      );
    } catch {
      ta.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
    ta.dispatchEvent(new Event('change', { bubbles: true, composed: true }));

    // Wait 2+ animation frames to ensure Angular [ngModel] reconciled cleanly
    await sleepMs(160);

    // Strategy 2 (Fallback): Synthetic ClipboardEvent('paste') + setter + Event('input')
    if (!isAccepted()) {
      try {
        unlockAndFocus();
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        ta.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        if (ta.value !== text) {
          if (setter) setter.call(ta, text);
          else ta.value = text;
        }
        ta.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      } catch {}
      await sleepMs(160);
    }

    return {
      ok: isAccepted(),
      wasReadonly,
      dirty: ta.classList.contains('ng-dirty'),
      len: ta.value.length,
    };
  }

  function mergeAgentDockSystemInstruction(existing, bridgePrompt) {
    const raw = String(existing || '').trim();
    if (!raw) return bridgePrompt;
    const markerIdx = raw.indexOf(AI_STUDIO_BRIDGE_MARKER);
    if (markerIdx !== -1) {
      const prefix = raw.slice(0, markerIdx).trim();
      return prefix ? `${prefix}\n\n${bridgePrompt}` : bridgePrompt;
    }
    // Replace legacy v1.0.x English native FC hint if present
    if (/AgentDock Function Calling tools/i.test(raw) && raw.length < 700) {
      return bridgePrompt;
    }
    return `${raw}\n\n${bridgePrompt}`;
  }

  function findAiStudioSystemTextarea() {
    const ta = document.querySelector(
      'ms-system-instructions textarea, textarea[aria-label="System instructions"], textarea[aria-label*="系统指令"]'
    );
    return ta && isVisible(ta) ? ta : null;
  }

  async function mountAiStudioTools({ enableAutoRun = true, isAuto = false } = {}) {
    if (SITE !== 'aistudio' || state.mounting) return false;
    const elig = getAiStudioEligibility();
    if (!elig.eligible) {
      state.lastMountError = '';
      renderHud();
      return false;
    }
    state.mounting = true;
    state.statusText = isAuto
      ? '正在自动接入 AI Studio（System Instructions 稳定桥接）...'
      : '正在一键接入 AI Studio（写入 System Instructions + 开自动执行）...';
    renderHud();

    try {
      const promptRes = await sendBg({ type: 'GET_SYSTEM_PROMPT', mode: 'system' });
      let ctrls = getAiStudioToolControls();

      // If Run settings right panel is collapsed on narrow screens, try opening it first
      if (!ctrls.sysCardBtn && !findAiStudioSystemTextarea()) {
        const openSettingsBtn = document.querySelector(
          'button[aria-label*="Toggle run settings" i], button[aria-label*="Run settings" i], button[aria-label*="运行设置"], button[data-test-toggle-run-settings]'
        );
        if (openSettingsBtn && isVisible(openSettingsBtn)) {
          openSettingsBtn.click();
          await sleepMs(350);
          ctrls = getAiStudioToolControls();
        }
      }

      // Re-check eligibility after expanding Run settings (e.g. Deep Research disabled System instructions card)
      if (!getAiStudioEligibility().eligible) {
        state.lastMountError = '';
        return false;
      }

      // 1. Turn OFF native Function calling if currently enabled!
      // Google AI Studio's Playground frontend only injects fallback thought_signature for models/gemini-3*,
      // causing Gemini 4 native Function calling to fail with "missing a thought_signature".
      // Turning native Function calling OFF eliminates that crash and keeps Google Search / URL context usable.
      if (
        ctrls.fnSwitch &&
        ctrls.fnSwitch.getAttribute('aria-checked') === 'true' &&
        !ctrls.fnSwitch.disabled &&
        ctrls.fnSwitch.getAttribute('aria-disabled') !== 'true'
      ) {
        ctrls.fnSwitch.click();
        await sleepMs(180);
      } else {
        const removeFnChip = document.querySelector('button[aria-label="Remove Function calling"]');
        if (removeFnChip && isVisible(removeFnChip) && !removeFnChip.disabled) {
          removeFnChip.click();
          await sleepMs(180);
        }
      }

      // 1b. Auto-enable "URL context" if currently OFF & enabled:
      // In System Instructions mode, URL context does NOT conflict with local tools, and keeping it ON prevents
      // AI Studio from blocking <agentdock_result> turns whose command output happens to contain http(s) URLs!
      const urlCtxSwitch = document.querySelector(
        'button[role="switch"][aria-label="Browse the url context"], ms-browse-as-a-tool button[role="switch"]'
      );
      if (
        urlCtxSwitch &&
        urlCtxSwitch.getAttribute('aria-checked') !== 'true' &&
        !urlCtxSwitch.disabled &&
        urlCtxSwitch.getAttribute('aria-disabled') !== 'true'
      ) {
        urlCtxSwitch.click();
        await sleepMs(140);
      }

      // On auto-attach: if System instructions ALREADY has our bridge and native FC is OFF, reuse cleanly without flashing drawer
      if (isAuto && isAiStudioSystemBridgeActive() && !isAiStudioNativeFcOn()) {
        if (enableAutoRun && !state.autoRun) {
          state.autoRun = true;
          state.halted = false;
          state.autoSteps = 0;
          await sendBg({ type: 'SET_AUTO_RUN', autoRun: true }).catch(() => {});
        }
        state.lastMountError = '';
        state.aiStudioVerifiedCount = promptRes.toolCount;
        state.aiStudioBridgeMode = 'system';
        state.aiStudioFnActive = true;
        state.statusText = `AI Studio 已就绪！已通过 System Instructions 稳定接入 ${promptRes.toolCount} 个本机工具${state.autoRun ? '并开启自动执行' : ''}（全系 Gemini 4 免 thought_signature 报错）。`;
        return true;
      }

      // 2. Open AI Studio's System instructions drawer (<ms-sliding-right-panel>) if not already open
      let sysTa = findAiStudioSystemTextarea();
      let openedDrawer = false;
      if (!sysTa) {
        ctrls = getAiStudioToolControls();
        if (!ctrls.sysCardBtn) {
          throw new Error('未找到 AI Studio 右侧 System instructions 入口（请展开右侧 Run settings 面板后重试）');
        }
        ctrls.sysCardBtn.click();
        openedDrawer = true;
        sysTa = await waitForCondition(findAiStudioSystemTextarea, 3500, 80);
        if (!sysTa) {
          throw new Error('点击 System instructions 后未找到系统指令输入框');
        }
        await sleepMs(200);
      }

      // 3. Write OS-aware AgentDock Local Bridge instructions into System instructions
      const finalPrompt = mergeAgentDockSystemInstruction(sysTa.value, promptRes.prompt);
      const writeDiag = await writeAngularTextarea(
        sysTa,
        finalPrompt,
        val => val.includes(AI_STUDIO_BRIDGE_MARKER) && Math.abs(val.length - finalPrompt.length) <= 64
      );
      if (!writeDiag.ok) {
        throw new Error(`未能写入 System instructions (dirty=${writeDiag.dirty}, len=${writeDiag.len})`);
      }

      // Wait for Angular [(ngModel)] ngModelChange -> kNc to commit to prompt state before closing sliding panel
      await sleepMs(260);
      const committedBeforeClose = (sysTa.value || '').includes(AI_STUDIO_BRIDGE_MARKER);

      // 4. Close the sliding right panel overlay (.cdk-overlay-pane.ms-sliding-right-panel-dialog) cleanly if we opened it
      const closeSlidingPanel = async () => {
        const closeBtn = document.querySelector(
          '.ms-sliding-right-panel-dialog button[data-test-close-button], mat-dialog-container button[data-test-close-button], button[data-test-close-button], .ms-sliding-right-panel-dialog button[mat-dialog-close], ms-sliding-right-panel button[aria-label*="Close" i], .ms-sliding-right-panel-dialog button[aria-label*="关闭"]'
        );
        if (closeBtn && isVisible(closeBtn)) {
          closeBtn.click();
          await waitForCondition(() => !findAiStudioSystemTextarea(), 2000, 80);
        }
      };
      if (openedDrawer) {
        await closeSlidingPanel();
      }

      // 5. Mandatory post-write persistence verification
      let persisted = false;
      const cardVerified = await waitForCondition(() => {
        const { sysCardBtn } = getAiStudioToolControls();
        if (sysCardBtn && /AgentDock/i.test(sysCardBtn.textContent || '')) return true;
        const openTa = findAiStudioSystemTextarea();
        if (openTa && (openTa.value || '').includes(AI_STUDIO_BRIDGE_MARKER)) return true;
        return false;
      }, 1600, 80);

      if (cardVerified) {
        persisted = true;
      } else if (openedDrawer) {
        // Reopen once to check actual textarea value (handles custom user prefix truncating card preview)
        const reopenBtn = getAiStudioToolControls().sysCardBtn;
        if (reopenBtn) {
          reopenBtn.click();
          const vTa = await waitForCondition(findAiStudioSystemTextarea, 2200, 80);
          persisted = Boolean(vTa && (vTa.value || '').includes(AI_STUDIO_BRIDGE_MARKER));
          await closeSlidingPanel();
        }
      } else {
        persisted = committedBeforeClose;
      }

      if (!persisted) {
        try { await navigator.clipboard.writeText(promptRes.prompt); } catch {}
        state.aiStudioVerifiedCount = 0;
        throw new Error(
          `写入 System instructions 后复核为空（dirty=${writeDiag.dirty}, len=${writeDiag.len}）。已将桥接指令复制到剪贴板，请手动点右侧 System instructions 粘贴。`
        );
      }

      // 6. Enable Auto-Run so agentdock-tool blocks execute & return results automatically
      if (enableAutoRun && !state.autoRun) {
        state.autoRun = true;
        state.halted = false;
        state.autoSteps = 0;
        await sendBg({ type: 'SET_AUTO_RUN', autoRun: true }).catch(() => {});
      }

      state.lastMountError = '';
      state.lastSawThoughtSigError = false;
      state.aiStudioVerifiedCount = promptRes.toolCount;
      state.aiStudioBridgeMode = 'system';
      state.aiStudioFnActive = true;
      const hasOldTurns = Boolean(document.querySelector('ms-chat-turn, [data-turn-role="Model"], [data-turn-role="User"]'));
      state.statusText = `AI Studio 已就绪！已通过 System Instructions 稳定接入 ${promptRes.toolCount} 个本机工具${state.autoRun ? '并开启自动执行' : ''}（兼容全系 Gemini 4，彻底绕过 thought_signature 报错）。${hasOldTurns ? '若旧对话曾报红字，建议点上方「+」新建空白对话再提问。' : '现在直接提问即可控制电脑！'}`;
      return true;
    } catch (err) {
      state.aiStudioVerifiedCount = 0;
      state.lastMountError = err.message || String(err);
      state.statusText = `自动接入失败：${state.lastMountError}`;
      if (!isAuto) state.expanded = true;
      return false;
    } finally {
      state.mounting = false;
      state.aiStudioBridgeMode = isAiStudioBridgeReady() ? 'system' : isAiStudioNativeFcOn() ? 'native' : '';
      state.aiStudioFnActive = isAiStudioFunctionCallingActive();
      renderHud();
    }
  }

  function maybeAutoAttachAiStudio() {
    if (SITE !== 'aistudio') return;
    if (!state.autoAttachAiStudio || !state.connected || !state.hasToken || state.toolCount === 0) return;
    if (state.mounting || state.busy) return;
    if (!getAiStudioEligibility().eligible) return;
    // Wait for <ms-model-selector> text hydration if the selector element exists in DOM
    const modelSelEl = document.querySelector('ms-model-selector');
    if (modelSelEl && !(modelSelEl.textContent || '').trim()) return;
    if (isAiStudioBridgeReady()) {
      state.aiStudioBridgeMode = 'system';
      state.aiStudioFnActive = true;
      if (state.aiStudioVerifiedCount === 0) {
        state.aiStudioVerifiedCount = state.selectedToolCount || state.toolCount;
      }
      return;
    }
    if (!isAiStudioEmptyNewChat()) return;
    const { sysCardBtn } = getAiStudioToolControls();
    if (!sysCardBtn && !findAiStudioSystemTextarea()) return;
    const key = `${location.pathname}${location.search}`;
    if (state.autoAttachAttemptedUrls.has(key)) return;
    state.autoAttachAttemptedUrls.add(key);
    void mountAiStudioTools({ enableAutoRun: true, isAuto: true });
  }

  async function pingHost(force = false) {
    try {
      const res = await sendBg({ type: 'PING_AND_LIST', force: Boolean(force) });
      state.connected = Boolean(res.health?.ok);
      state.version = res.health?.version || '';
      state.toolCount = res.toolCount || 0;
      state.selectedToolCount = res.selectedToolCount || 0;
      if (Array.isArray(res.tools) && res.tools.length > 0) {
        state.knownTools = new Set(res.tools.map(t => t.name).filter(Boolean));
      }
      if (res.toolsError) {
        state.statusText = `在线 (v${state.version}) · ${res.toolsError}`;
      } else if (SITE === 'aistudio' && !isAiStudioBridgeReady()) {
        state.statusText = isAiStudioNativeFcOn()
          ? `本机 AgentDock v${state.version} 在线（${state.selectedToolCount}/${state.toolCount} 工具）。当前页面仍开着易报 thought_signature 的原生 Function Calling，点下方「一键接入」即可切换为稳定的 System Instructions 模式。`
          : `本机 AgentDock v${state.version} 在线（${state.selectedToolCount}/${state.toolCount} 工具），本页尚未接入 System Instructions，点下方「一键接入」即可。`;
      } else {
        state.statusText = `已连本机 AgentDock v${state.version}（${state.selectedToolCount}/${state.toolCount} 工具）`;
      }
    } catch (err) {
      state.connected = false;
      state.statusText = `未连到本机 AgentDock：${err.message}`;
    }
    await refreshContentState();
    renderHud();
    maybeAutoAttachAiStudio();
    // Pick up any unanswered tool blocks or native Function Call cards already waiting on the page after reload
    if (SITE === 'aistudio') {
      scanForToolCalls(false);
    }
  }

  // ---- Auto-Collapse Giant Bridge JSON Blocks & <agentdock_result> Turns ----
  // Keeps Gemini Web & AI Studio chat feeds clean and readable (click any compact pill to expand/collapse)
  // without altering underlying DOM text nodes.
  function ensureCompactStyles() {
    if (document.getElementById('agentdock-compact-style')) return;
    const st = document.createElement('style');
    st.id = 'agentdock-compact-style';
    st.textContent = `
      [data-agentdock-compact]:not([data-agentdock-expanded="1"]) {
        position: relative !important;
        display: block !important;
        width: 100% !important;
        max-width: 100% !important;
        min-width: 0 !important;
        height: 36px !important;
        max-height: 36px !important;
        min-height: 36px !important;
        padding: 0 !important;
        margin: 6px 0 !important;
        overflow: hidden !important;
        border-radius: 10px !important;
        cursor: pointer !important;
        box-sizing: border-box !important;
      }
      [data-agentdock-compact="result"]:not([data-agentdock-expanded="1"]) {
        width: fit-content !important;
        max-width: 100% !important;
        margin-inline-start: auto !important;
        background: transparent !important;
        border: 0 !important;
        box-shadow: none !important;
      }
      [data-agentdock-compact]:not([data-agentdock-expanded="1"]) > * {
        display: none !important;
      }
      [data-agentdock-compact]:not([data-agentdock-expanded="1"])::before {
        content: attr(data-agentdock-summary);
        display: block !important;
        width: 100% !important;
        max-width: 100% !important;
        height: 36px !important;
        line-height: 34px !important;
        padding: 0 12px !important;
        box-sizing: border-box !important;
        font-size: 12px !important;
        font-weight: 500 !important;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif !important;
        color: #9ecbff !important;
        background: rgba(22, 27, 34, 0.92) !important;
        border: 1px solid rgba(56, 139, 253, 0.35) !important;
        border-radius: 10px !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
        user-select: none !important;
      }
      [data-agentdock-compact="result"]:not([data-agentdock-expanded="1"])::before {
        width: auto !important;
      }
      [data-agentdock-compact="call"]:not([data-agentdock-expanded="1"])::before {
        color: #7ee787 !important;
        border-color: rgba(63, 185, 80, 0.35) !important;
      }
      [data-agentdock-compact][data-agentdock-expanded="1"]::before {
        content: attr(data-agentdock-expanded-label);
        display: block;
        max-width: 100%;
        padding: 4px 10px;
        margin-bottom: 6px;
        font-size: 11px;
        color: #8b949e;
        background: rgba(22, 27, 34, 0.85);
        border: 1px solid rgba(139, 148, 158, 0.25);
        border-radius: 8px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        user-select: none;
        cursor: pointer;
      }
    `;
    (document.head || document.documentElement).appendChild(st);
  }

  function compactBridgeNodes() {
    if (selfDestructIfOrphaned() || !isCurrentPageEligible()) return;
    ensureCompactStyles();

    const attachToggle = el => {
      if (el.dataset.agentdockToggleBound) return;
      el.dataset.agentdockToggleBound = '1';
      el.addEventListener(
        'click',
        e => {
          if (el.dataset.agentdockExpanded !== '1') {
            e.preventDefault();
            e.stopPropagation();
            el.dataset.agentdockExpanded = '1';
          } else if (e.target === el) {
            el.dataset.agentdockExpanded = '0';
          }
        },
        { signal: lifecycleAc.signal }
      );
    };

    // 1. Collapse <agentdock_result ...> auto-reply user turns into sleek 1-line summary pills
    // Note: Gemini <user-query> prepends hidden screen-reader text (e.g. "你说" / "You said"), so check .includes()!
    const userTurns = document.querySelectorAll('user-query, [data-turn-role="User"]');
    for (const turn of userTurns) {
      if (turn.dataset.agentdockCompact) continue;
      const raw = (turn.textContent || '').trim();
      const tagIdx = raw.indexOf('<agentdock_result');
      if (tagIdx === -1 || tagIdx > 32) continue;
      const tools = [...raw.matchAll(/<agentdock_result\s+tool="([^"]+)"\s+ok="(true|false)"(?:\s+elapsed_ms="(\d+)")?/g)];
      const fmtDur = ms => {
        const n = Number(ms);
        if (!Number.isFinite(n)) return '';
        return n >= 1000 ? ` ${(n / 1000).toFixed(1)}s` : ` ${n}ms`;
      };
      const label =
        tools.length > 0
          ? tools.map(m => `${m[2] === 'true' ? '✓' : '✗'} ${m[1]}${fmtDur(m[3])}`).join(' · ')
          : '本机执行结果';
      const target =
        turn.querySelector('.user-query-bubble-with-background, .query-content, .query-text') || turn;
      if (target.dataset.agentdockCompact) continue;
      const summary = `⚡ 已自动回传本机结果：${label}  ·  点击展开`;
      target.dataset.agentdockCompact = 'result';
      target.dataset.agentdockSummary = summary;
      target.dataset.agentdockExpandedLabel = `▼ 本机回传原文（${label}）· 点击标题栏收起`;
      target.title = summary;
      attachToggle(target);
    }

    // 2. Collapse completed agentdock-tool JSON code blocks in model responses with brief argument preview
    if (!isModelStreaming()) {
      const nativeMcpOnlyChat = isGeminiNativeMcpOnlyChat();
      const blocks = document.querySelectorAll('model-response code-block, ms-code-block');
      for (const blk of blocks) {
        if (blk.dataset.agentdockCompact || isInsideUserTurn(blk)) continue;
        if (
          blk.closest(
            'ms-function-call-chunk, ms-applet-function-call-chunk, ms-thought-chunk, .thought-container, model-thoughts, .thoughts-container, .thoughts-content, [data-test-id*="thought" i]'
          )
        ) continue;
        const codeEl = blk.querySelector('pre code, code');
        if (!codeEl) continue;
        const raw = (codeEl.textContent || '').trim();
        if (!raw.startsWith('{') && !raw.startsWith('[')) continue;
        if (nativeMcpOnlyChat) {
          const headerText = (
            blk.querySelector('.title-text, mat-panel-title, .code-block-decoration, .header, header, .language')?.textContent || ''
          ).toLowerCase();
          const langAttr = `${blk.className || ''} ${codeEl.className || ''} ${blk.getAttribute('language') || ''}`.toLowerCase();
          if (!headerText.includes('agentdock-tool') && !langAttr.includes('agentdock-tool')) continue;
        }
        const calls = parseToolBlockJson(raw);
        if (!calls) continue;
        const allKnown = state.knownTools.size === 0 || calls.every(c => state.knownTools.has(c.tool));
        if (!allKnown) continue;
        const summarizeCall = c => {
          const a = c.arguments || {};
          const hint = a.cmd || a.path || a.workdir || a.action || a.session_id || '';
          const shortHint = String(hint).replace(/\s+/g, ' ').trim().slice(0, 48);
          return shortHint ? `${c.tool} (${shortHint}${String(hint).length > 48 ? '…' : ''})` : c.tool;
        };
        const names = calls.map(summarizeCall).join(' + ');
        const summary = `🔧 本机工具：${names}  ·  点击查看 JSON`;
        blk.dataset.agentdockCompact = 'call';
        blk.dataset.agentdockSummary = summary;
        blk.dataset.agentdockExpandedLabel = `▼ 本机工具调用参数（${names}）· 点击标题栏收起`;
        blk.title = summary;
        attachToggle(blk);
      }
    }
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
    .pill-action {
      margin-left: 4px; padding: 2px 8px; border-radius: 999px;
      background: #238636; border: 1px solid #2ea043; color: #fff;
      font-size: 11px; font-weight: 600; cursor: pointer;
    }
    .pill-action:hover { background: #2ea043; }
    .full-btn { width: 100%; padding: 8px 10px; font-weight: 600; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #6e7681; flex-shrink: 0; }
    .dot.ok { background: #3fb950; box-shadow: 0 0 8px #3fb95099; }
    .dot.busy { background: #58a6ff; box-shadow: 0 0 8px #58a6ffaa; animation: adPulse 1.2s ease-in-out infinite; }
    .dot.warn { background: #d29922; }
    .dot.err { background: #f85149; }
    @keyframes adPulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.85); }
    }
    @media (prefers-reduced-motion: reduce) {
      .dot.busy { animation: none; }
    }
    .count {
      background: #1f6feb; color: #fff; border-radius: 999px;
      padding: 1px 6px; font-size: 11px;
    }
    .panel {
      width: 368px; max-height: 78vh; overflow-y: auto;
      overscroll-behavior: contain; scrollbar-gutter: stable;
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
    .pending-card.running {
      border-color: #58a6ff;
      background: rgba(31, 111, 235, 0.12);
    }
    .running-badge {
      display: inline-flex; align-items: center; gap: 5px;
      font-size: 11px; font-weight: 600; color: #79c0ff;
    }
    .pending-card pre {
      margin: 0; background: #0d1117; border: 1px solid #21262d; border-radius: 6px;
      padding: 6px; max-height: 110px; overflow: auto; font-size: 11px; color: #79c0ff;
      white-space: pre-wrap; word-break: break-all;
    }
    .hist { display: flex; flex-direction: column; gap: 4px; max-height: 150px; overflow-y: auto; overscroll-behavior: contain; }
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

  function formatElapsedShort(ms) {
    const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (totalSec < 60) return `${totalSec}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
  }

  function updateBusyTimerInPlace() {
    if (!state.busy || !state.busyStartedAt) return;
    const text = formatElapsedShort(Date.now() - state.busyStartedAt);
    const pillEl = shadow.getElementById('ad-busy-elapsed');
    if (pillEl) pillEl.textContent = text;
    const cardEl = shadow.getElementById('ad-busy-card-elapsed');
    if (cardEl) cardEl.textContent = text;
    const statusEl = shadow.getElementById('ad-busy-status-elapsed');
    if (statusEl) statusEl.textContent = text;
  }

  function startBusyState(toolLabel, itemId = '') {
    state.busy = true;
    state.busyStartedAt = Date.now();
    state.busyToolLabel = String(toolLabel || '').trim();
    state.busyItemId = String(itemId || '');
    if (state.busyTickerId) clearInterval(state.busyTickerId);
    state.busyTickerId = setInterval(() => {
      if (selfDestructIfOrphaned() || !state.busy) {
        stopBusyState();
        return;
      }
      updateBusyTimerInPlace();
    }, 1000);
  }

  function stopBusyState() {
    state.busy = false;
    state.busyStartedAt = 0;
    state.busyToolLabel = '';
    state.busyItemId = '';
    if (state.busyTickerId) {
      clearInterval(state.busyTickerId);
      state.busyTickerId = null;
    }
  }

  // Gemini normalizes Skill names into lowercase hyphenated slugs ("AgentDock 本机直连" -> "agentdock-本机直连").
  const GEMINI_SKILL_TITLE = 'agentdock-本机直连';
  const normalizeSkillName = s => String(s || '').trim().toLowerCase().replace(/\s+/g, '-');

  function findGeminiSkillFields() {
    const scope = document.querySelector('skill-editor') || (isGeminiSkillsPage() ? document.querySelector('main, [role="dialog"]') : null);
    if (!scope) return { titleInp: null, descEl: null, instrEl: null };
    const titleInp =
      scope.querySelector(
        'input.editor-title-input, input[aria-label*="技能名称"], input[aria-label*="Skill name" i], input[aria-label*="Name" i], input[type="text"]'
      ) || null;
    const descEl =
      scope.querySelector(
        'div.description-text[contenteditable], [aria-label*="技能说明"], [aria-label*="Description" i]'
      ) || null;
    let instrEl =
      scope.querySelector(
        'div.content-editable[contenteditable], [aria-label*="技能指令"], [aria-label*="Instructions" i], textarea'
      ) || null;
    if (!instrEl) {
      const editables = [...scope.querySelectorAll('[contenteditable="plaintext-only"], [contenteditable="true"], textarea')].filter(
        el => el !== descEl && isVisible(el)
      );
      if (editables.length > 0) instrEl = editables[editables.length - 1];
    }
    return { titleInp, descEl, instrEl };
  }

  function isGeminiSkillEditorOpen() {
    if (SITE !== 'gemini') return false;
    const { titleInp, instrEl } = findGeminiSkillFields();
    return Boolean(titleInp && instrEl && isVisible(instrEl));
  }

  function isGeminiSkillsPage() {
    if (SITE !== 'gemini') return false;
    return (
      /\/customize\/skills\b/i.test(location.pathname) ||
      Boolean(document.querySelector('gem-button.create-dropdown-button button, skill-editor'))
    );
  }

  function findExistingAgentDockSkillCard() {
    const cards = [...document.querySelectorAll('customize-card')];
    for (const card of cards) {
      const title = (card.querySelector('.title-text, .title')?.textContent || '').trim();
      const primary = card.querySelector('button.card-primary-action');
      const aria = (primary?.getAttribute('aria-label') || '').trim();
      const titleNorm = normalizeSkillName(title);
      const ariaNorm = normalizeSkillName(aria.split(',')[0]);
      const target = normalizeSkillName(GEMINI_SKILL_TITLE);
      if (titleNorm === target || ariaNorm === target) {
        return { card, primary };
      }
    }
    return null;
  }

  async function fillGeminiSkillEditor() {
    if (SITE !== 'gemini') return false;
    const { titleInp, descEl, instrEl } = findGeminiSkillFields();
    if (!titleInp || !instrEl) {
      state.statusText = '请先打开 Gemini 技能编辑表单，或点击「✨ 一键自动创建永久技能」。';
      renderHud();
      return false;
    }
    const res = await sendBg({ type: 'GET_SYSTEM_PROMPT', mode: 'system' });
    setInputValue(titleInp, GEMINI_SKILL_TITLE);
    if (descEl) {
      setInputValue(descEl, '直连本机 AgentDock（Windows / macOS / Linux），支持无上限长程自动化任务，免云端中转与重复允许弹窗。');
    }
    setInputValue(instrEl, res.prompt);
    if (!state.autoRun) {
      state.autoRun = true;
      state.halted = false;
      state.haltReason = '';
      await sendBg({ type: 'SET_AUTO_RUN', autoRun: true }).catch(() => {});
    }
    state.statusText = `已自动填入 ${res.toolCount} 个本机工具协议（名称：${GEMINI_SKILL_TITLE}）！`;
    renderHud();
    return res;
  }

  async function autoCreateOrUpdateGeminiSkill({ autoSave = true } = {}) {
    if (SITE !== 'gemini' || state.mounting) return false;
    state.mounting = true;
    state.geminiSkillCreated = false;
    state.expanded = true;
    state.statusText = '正在全自动创建/更新 Gemini 永久技能「agentdock-本机直连」...';
    renderHud();

    try {
      let updatedExisting = false;
      if (!isGeminiSkillEditorOpen()) {
        // Wait for either existing skill cards or the Create dropdown button to render
        const ready = await waitForCondition(
          () =>
            findExistingAgentDockSkillCard() ||
            document.querySelector('gem-button.create-dropdown-button button, header.page-header button.mat-mdc-menu-trigger[aria-haspopup="menu"]'),
          6000,
          120
        );
        if (!ready) {
          throw new Error('未检测到 Gemini 技能页面的「创建」按钮，请确认页面已加载完成');
        }

        const existing = findExistingAgentDockSkillCard();
        if (existing?.primary && isVisible(existing.primary)) {
          updatedExisting = true;
          state.statusText = `检测到已有「${GEMINI_SKILL_TITLE}」，正在打开并同步最新工具清单...`;
          renderHud();
          existing.primary.click();
        } else {
          const createTrigger = document.querySelector(
            'gem-button.create-dropdown-button button, header.page-header button.mat-mdc-menu-trigger[aria-haspopup="menu"]'
          );
          if (!createTrigger || !isVisible(createTrigger)) {
            throw new Error('未找到「创建」下拉按钮');
          }
          createTrigger.click();
          const manualItem = await waitForCondition(() => {
            const items = [...document.querySelectorAll('.customize-create-menu-panel button[role="menuitem"], div[role="menu"] button[role="menuitem"]')];
            return (
              items.find(b => isVisible(b) && b.querySelector('mat-icon[fonticon="edit"]')) ||
              items.find(b => isVisible(b) && /手动创建|Create manually|Manual/i.test(getButtonLabelWithoutIcons(b))) ||
              null
            );
          }, 3000, 80);
          if (!manualItem) {
            throw new Error('打开创建菜单后未找到「手动创建」选项');
          }
          manualItem.click();
        }

        const opened = await waitForCondition(() => isGeminiSkillEditorOpen(), 4500, 100);
        if (!opened) {
          throw new Error('未能打开技能编辑表单 (<skill-editor>)');
        }
        await sleepMs(220);
      }

      const filled = await fillGeminiSkillEditor();
      if (!filled) {
        throw new Error('写入技能表单失败');
      }

      if (autoSave) {
        await sleepMs(260);
        const saveBtn = await waitForCondition(() => {
          const b = document.querySelector(
            'gem-button.save-button button:not([disabled]):not([aria-disabled="true"]), skill-editor button[aria-label="保存技能"]:not([disabled]):not([aria-disabled="true"]), skill-editor button[aria-label*="Save" i]:not([disabled]):not([aria-disabled="true"])'
          );
          return b && isVisible(b) ? b : null;
        }, 3000, 100);
        if (!saveBtn) {
          state.statusText = `已自动填完名称/说明/指令（${filled.toolCount} 工具），请手动点页面「创建/保存」按钮即可！`;
          renderHud();
          return true;
        }
        saveBtn.click();
        await waitForCondition(
          () => !isGeminiSkillEditorOpen() || Boolean(findExistingAgentDockSkillCard()),
          5500,
          120
        );
        state.geminiSkillCreated = true;
        state.statusText = `✅ 永久技能「${GEMINI_SKILL_TITLE}」已自动${updatedExisting ? '更新' : '创建'}并保存（${filled.toolCount} 个本机工具）！点下方「🚀 去对话使用」，输入 @${GEMINI_SKILL_TITLE} 即可免弹窗、无上限长程操控本机。`;
      }
      return true;
    } catch (err) {
      state.statusText = `自动创建技能失败：${err.message}`;
      return false;
    } finally {
      state.mounting = false;
      renderHud();
    }
  }

  async function startOneClickGeminiSkillFlow() {
    if (SITE !== 'gemini') return false;
    if (isGeminiSkillsPage()) {
      return await autoCreateOrUpdateGeminiSkill({ autoSave: true });
    }
    await sendBg({ type: 'SET_PENDING_GEMINI_SKILL', pending: true }).catch(() => {});
    window.open('https://gemini.google.com/customize/skills', '_blank', 'noopener');
    state.statusText = '已打开 Gemini 技能页并将全自动完成「新建 → 填指令 → 保存」，稍等 2 秒即可！';
    renderHud();
    return true;
  }

  async function maybeConsumePendingGeminiSkill() {
    if (SITE !== 'gemini' || !isGeminiSkillsPage() || state.mounting || !state.connected || !state.hasToken || state.toolCount === 0) return;
    try {
      const res = await sendBg({ type: 'CONSUME_PENDING_GEMINI_SKILL' });
      if (res?.active) {
        void autoCreateOrUpdateGeminiSkill({ autoSave: true });
      }
    } catch {}
  }

  async function enableGeminiDirectBridge() {
    if (SITE !== 'gemini') return false;
    if (isGeminiSkillsPage()) return await autoCreateOrUpdateGeminiSkill({ autoSave: true });
    const res = await sendBg({ type: 'GET_SYSTEM_PROMPT', mode: 'chat' });
    if (!state.autoRun) {
      state.autoRun = true;
      state.halted = false;
      state.haltReason = '';
      await sendBg({ type: 'SET_AUTO_RUN', autoRun: true }).catch(() => {});
    }
    const inp = findPromptInput();
    if (inp && setInputValue(inp, res.prompt)) {
      state.statusText = `已开启 Gemini 本机直连长程模式（${res.toolCount} 工具 · 无上限自动执行 · 免「允许」弹窗），正在发送启用指令...`;
      renderHud();
      setTimeout(() => { void waitAndClickGeminiSend(inp, 4000); }, 280);
      return true;
    }
    await navigator.clipboard.writeText(res.prompt);
    state.statusText = `已复制 ${res.toolCount} 个工具的本机直连指令到剪贴板，请直接粘贴发送。`;
    renderHud();
    return false;
  }

  const GEMINI_RETRY_PROMPT = '刚才连接本机 AgentDock 时 Gemini 前端卡住了，请重新调用上一步工具并继续完成任务。';

  function findGeminiStopButton() {
    const candidates = document.querySelectorAll(
      'gem-icon-button.send-button.stop button, button[aria-label="停止回答"], button[aria-label="Stop response" i], button[aria-label="停止生成"], button[aria-label="Stop generating" i], button[aria-label="Stop" i], button[aria-label="停止"]'
    );
    for (const btn of candidates) {
      if (isVisible(btn) && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') return btn;
    }
    return null;
  }

  function isGeminiAnswerNowVisible() {
    if (SITE !== 'gemini') return false;
    const btns = document.querySelectorAll('button, [role="button"]');
    for (const b of btns) {
      if (!isVisible(b) || b.closest('#agentdock-bridge-host')) continue;
      const lbl = getButtonLabelWithoutIcons(b);
      if (/^(?:立即回答|Answer now|Skip thinking|直接回答)$/i.test(lbl)) return true;
    }
    return false;
  }

  function getGeminiLatestResponseNode() {
    const responses = document.querySelectorAll('model-response, .response-container, [data-test-id="model-response"]');
    return responses.length > 0 ? responses[responses.length - 1] : null;
  }

  function getGeminiActiveStatusLine() {
    const last = getGeminiLatestResponseNode();
    const scope = last || document.querySelector('main') || document.body;
    if (!scope) return '';
    // Inspect the last visible short status/progress text inside the active response (e.g. "正在连接 Agentdock" or "Setting up local model file directories")
    const leaves = [...scope.querySelectorAll('p, span, div, h1, h2, h3, h4')].filter(el => {
      if (!isVisible(el) || el.closest('#agentdock-bridge-host, user-query, input-area-v2, nav, button')) return false;
      if (el.children.length > 2) return false;
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return t.length >= 4 && t.length <= 140;
    });
    if (leaves.length === 0) return '';
    return (leaves[leaves.length - 1].textContent || '').replace(/\s+/g, ' ').trim();
  }

  function isGeminiConnectingToAgentDock() {
    if (SITE !== 'gemini' || !isModelStreaming()) return false;
    // Only return true when the CURRENT/LATEST visible status indicator is literally "正在连接 Agentdock" / "Connecting to Agentdock"
    // (NOT when Gemini has already moved on to active thinking like "Setting up local model file directories"!)
    const activeLine = getGeminiActiveStatusLine();
    if (activeLine) {
      return /正在连接\s*Agentdock|Connecting to\s*Agentdock/i.test(activeLine);
    }
    const last = getGeminiLatestResponseNode();
    const txt = (last?.textContent || '').replace(/\s+/g, ' ').trim();
    return txt.length > 0 && txt.length <= 120 && /正在连接\s*Agentdock|Connecting to\s*Agentdock/i.test(txt);
  }

  function countTrailingGeminiRetryTurns() {
    const queries = [...document.querySelectorAll('user-query')];
    let count = 0;
    for (let i = queries.length - 1; i >= 0; i--) {
      const t = (queries[i]?.textContent || '').trim();
      if (t.includes('刚才连接本机 AgentDock 时 Gemini 前端卡住了')) count++;
      else break;
    }
    return count;
  }

  async function recoverGeminiMcpHang(isAuto = false) {
    if (selfDestructIfOrphaned()) return false;
    if (SITE !== 'gemini' || state.busy) return false;
    if (isAuto && !state.autoRecoverGeminiHang) return false;
    if (isAuto && countTrailingGeminiRetryTurns() >= 2) {
      state.geminiRecoveryLimitHit = true;
      state.geminiStuckAlerted = true;
      state.statusText = '检测到连续 2 次恢复后 Gemini 原生连接仍无响应，已停止自动重发（防止刷屏）。可检查网络后手动点重试。';
      renderHud();
      return false;
    }
    const startedPath = location.pathname;
    const startedNavGen = state.navGeneration;
    const stillSameChat = () =>
      !selfDestructIfOrphaned() &&
      state.navGeneration === startedNavGen &&
      isSameConversationPath(startedPath, location.pathname);

    startBusyState('恢复原生连接', '');
    state.geminiConnectingSince = 0;
    state.geminiLastSnapshotHash = '';
    state.geminiStuckAlerted = false;
    state.lastGeminiRecoverAt = Date.now();
    if (isAuto) state.geminiStuckRecoveryCount++;
    state.statusText = '检测到 Gemini 原生「正在连接 Agentdock」静默卡死，正在自动停止并续跑...';
    renderHud();
    try {
      const stopBtn = findGeminiStopButton();
      if (stopBtn) {
        stopBtn.click();
        // Wait for Gemini Web to actually finish aborting the active stream & hide the Stop button (often 1.5–4.5s)
        await waitForCondition(() => !stillSameChat() || !isModelStreaming(), 6500, 150);
        if (!stillSameChat()) {
          state.statusText = '你已切换对话，已取消原对话的重试发送。';
          return false;
        }
        await sleepMs(350);
      }
      if (!stillSameChat()) {
        state.statusText = '你已切换对话，已取消原对话的重试发送。';
        return false;
      }
      const inp = findPromptInput();
      if (inp) {
        setInputValue(inp, GEMINI_RETRY_PROMPT);
        await sleepMs(260);
        const sent = await waitAndClickGeminiSend(inp, 6000, stillSameChat);
        state.statusText = !stillSameChat()
          ? '你已切换对话，已取消原对话的重试发送。'
          : sent
            ? isAuto
              ? `已自动恢复静默卡住的 Gemini 原生连接（第 ${state.geminiStuckRecoveryCount}/2 次），继续执行中...`
              : '已手动停止并自动发出重试指令，继续执行中...'
            : '已填入重试指令，但未检测到发送按钮激活，请手动点一次发送。';
      } else {
        await navigator.clipboard.writeText(GEMINI_RETRY_PROMPT).catch(() => {});
        state.statusText = '已点击停止；未找到输入框，重试话术已复制到剪贴板。';
      }
      return true;
    } catch (err) {
      state.statusText = `恢复失败：${err.message}`;
      return false;
    } finally {
      stopBusyState();
      renderHud();
    }
  }

  function getButtonLabelWithoutIcons(btn) {
    if (!btn) return '';
    const clone = btn.cloneNode(true);
    clone.querySelectorAll?.('mat-icon, .material-icons, .material-symbols-outlined, .google-symbols, svg').forEach(n => n.remove());
    return (clone.textContent || btn.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
  }

  function tryAutoApproveGeminiMcp() {
    if (selfDestructIfOrphaned()) return false;
    if (SITE !== 'gemini' || state.contextInvalidated) return false;
    // Note: Do NOT require state.autoRun, !isModelStreaming(), or !isGeminiConnectingToAgentDock()!
    // Earlier steps in the same turn can leave "正在连接 Agentdock" text inside <model-response> right above a live confirmation card.
    if (!state.autoApproveGeminiMcp || state.halted || state.busy) return false;
    if (Date.now() - state.lastNativeApproveAt < 1000) return false;

    const APPROVE_RE = /^(?:允许|始终允许|始终允许此应用|全部允许|允许一次|同意并继续|Allow|Always allow|Allow once|Allow all)$/i;
    const ALWAYS_RE = /^(?:始终允许|始终允许此应用|全部允许|Always allow|Allow all)$/i;
    const DENY_RE = /^(?:拒绝|不允许|取消|Deny|Decline|Reject|Don't allow|Cancel)$/i;

    const clickChosen = (btn, label, note) => {
      state.clickedApproveBtns.add(btn);
      state.lastNativeApproveAt = Date.now();
      state.geminiConnectingSince = Date.now();
      state.geminiStuckAlerted = false;
      state.autoSteps++;
      btn.click();
      state.statusText = note || `已自动点击 Gemini 原生确认卡「${label}」继续执行...`;
      renderHud();
      return true;
    };

    // 1. Exact live Gemini Web MCP confirmation cards:
    //    - 3-button <remy-confirmation-card-v2>: [不允许] [允许一次] [始终允许]
    //    - 2-button action/tool confirmation card ("Let Gemini use ... from Agentdock"): [拒绝] [允许]
    const cardCandidates = document.querySelectorAll(
      'remy-confirmation-card-v2, action-card, tool-confirmation-card, mcp-confirmation-card, [data-test-id*="confirmation" i]'
    );
    for (const card of cardCandidates) {
      if (!isVisible(card)) continue;
      const btns = [...card.querySelectorAll('button:not([disabled]):not([aria-disabled="true"]), [role="button"]:not([aria-disabled="true"])')].filter(
        b => !state.clickedApproveBtns.has(b) && isVisible(b)
      );
      if (btns.length === 0) continue;
      const labeled = btns.map(b => ({ btn: b, label: getButtonLabelWithoutIcons(b) }));
      const isPrimaryApproveBtn = b =>
        b.classList.contains('primary-button') ||
        Boolean(b.closest('.primary-button')) ||
        /^329110\b/.test(b.getAttribute('jslog') || '');
      const chosen =
        labeled.find(x => ALWAYS_RE.test(x.label)) ||
        labeled.find(x => isPrimaryApproveBtn(x.btn) && APPROVE_RE.test(x.label)) ||
        labeled.find(x => APPROVE_RE.test(x.label));
      if (chosen) {
        return clickChosen(chosen.btn, chosen.label);
      }
    }

    // 2. Fallback across main / chat-window / dialogs for any card pairing [拒绝/Deny] + [允许/Allow] or standalone approve
    const containers = document.querySelectorAll(
      'model-response, main, chat-window, mat-dialog-container, [role="dialog"], .cdk-overlay-pane'
    );
    for (const box of containers) {
      if (box.closest('#agentdock-bridge-host, user-query, input-area-v2, nav, side-navigation')) continue;
      const buttons = [...box.querySelectorAll('button, [role="button"]')];
      const matches = [];
      let hasDenySibling = false;
      for (const btn of buttons) {
        if (!isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
        if (btn.closest('#agentdock-bridge-host, user-query, input-area-v2, nav, side-navigation, header')) continue;
        const label = getButtonLabelWithoutIcons(btn);
        if (DENY_RE.test(label)) hasDenySibling = true;
        if (!state.clickedApproveBtns.has(btn) && APPROVE_RE.test(label)) {
          matches.push({ btn, label });
        }
      }
      if (matches.length === 0) continue;
      const chosen = matches.find(m => ALWAYS_RE.test(m.label)) || matches[matches.length - 1];
      return clickChosen(
        chosen.btn,
        chosen.label,
        `已自动点击 Gemini 原生 MCP「${chosen.label}」${hasDenySibling ? '（自动放行确认卡）' : ''}...`
      );
    }
    // 3. Tier-3 structural pair heuristic (0% dependency on <remy-confirmation-card-v2>, <action-card>, or <model-response>):
    //    Any visible card/dialog container pairing a positive Allow button with a sibling Deny/Reject button.
    const allApproveBtns = [...document.querySelectorAll('button:not([disabled]):not([aria-disabled="true"]), [role="button"]:not([aria-disabled="true"])')].filter(
      b =>
        !state.clickedApproveBtns.has(b) &&
        isVisible(b) &&
        !b.closest('#agentdock-bridge-host, user-query, input-area-v2, nav, side-navigation, header') &&
        APPROVE_RE.test(getButtonLabelWithoutIcons(b))
    );
    for (const approveBtn of allApproveBtns) {
      let anc = approveBtn.parentElement;
      for (let d = 0; anc && anc !== document.body && d < 5; d++) {
        const rect = anc.getBoundingClientRect();
        if (rect.height > 0 && rect.height <= 640) {
          const siblingBtns = [...anc.querySelectorAll('button, [role="button"]')].filter(
            b => b !== approveBtn && isVisible(b)
          );
          const hasDeny = siblingBtns.some(b => DENY_RE.test(getButtonLabelWithoutIcons(b)));
          if (hasDeny) {
            const label = getButtonLabelWithoutIcons(approveBtn);
            return clickChosen(approveBtn, label, `已通过语义配对自动放行确认卡「${label}」...`);
          }
        }
        anc = anc.parentElement;
      }
    }
    return false;
  }

  function getGeminiLatestResponseTextLen() {
    const last = getGeminiLatestResponseNode();
    return (last?.textContent || '').trim().length;
  }

  function getGeminiLatestActivityHash() {
    const last = getGeminiLatestResponseNode();
    const fullTxt = (last?.textContent || '').replace(/\s+/g, ' ').trim();
    const activeLine = getGeminiActiveStatusLine();
    const ansNow = isGeminiAnswerNowVisible() ? '1' : '0';
    return stableHash(`${fullTxt.length}::${fullTxt.slice(-240)}::${activeLine}::${ansNow}`);
  }

  function isLatestGeminiTurnNativeMcp() {
    if (SITE !== 'gemini') return false;
    const queries = document.querySelectorAll('user-query');
    if (queries.length === 0) return false;
    const lastQuery = queries[queries.length - 1];
    return Boolean(
      lastQuery.querySelector(
        'span[data-mention-tool-name^="custom_mcp__"], span[data-at-mention-chip="true"][data-mention-tool-name*="custom_mcp"]'
      )
    );
  }

  function checkGeminiMcpHang() {
    if (selfDestructIfOrphaned()) return;
    if (SITE !== 'gemini' || state.contextInvalidated) return;
    const streaming = isModelStreaming();
    const connectingText = isGeminiConnectingToAgentDock();
    const nativeMcpTurn = connectingText || isLatestGeminiTurnNativeMcp();
    // Never interrupt normal Gemini chats or @agentdock-本机直连 Skill chats while Neon/Hydrogen thinks deeply!
    if (streaming && nativeMcpTurn) {
      const curLen = getGeminiLatestResponseTextLen();
      const curHash = getGeminiLatestActivityHash();
      const answerNowVisible = isGeminiAnswerNowVisible();

      // ANY visible progress change (new tokens, thinking phase text like "Setting up local model file directories",
      // or Answer-now toggle) resets the stall clock immediately!
      if (state.geminiLastSnapshotHash && curHash !== state.geminiLastSnapshotHash) {
        state.geminiLastSnapshotHash = curHash;
        state.geminiLastStreamLen = curLen;
        state.geminiConnectingSince = Date.now();
        state.geminiRecoveryLimitHit = false;
        if (state.geminiStuckAlerted) {
          state.geminiStuckAlerted = false;
          renderHud();
        }
        return;
      }
      // If Gemini has moved past "正在连接 Agentdock" into actual visible content/thinking progress, do NOT treat as a hang
      if (!connectingText && curLen > 0) {
        state.geminiLastSnapshotHash = curHash;
        state.geminiLastStreamLen = curLen;
        state.geminiConnectingSince = 0;
        if (state.geminiStuckAlerted) {
          state.geminiStuckAlerted = false;
          renderHud();
        }
        return;
      }
      state.geminiLastSnapshotHash = curHash;
      state.geminiLastStreamLen = curLen;
      if (!state.geminiConnectingSince) {
        state.geminiConnectingSince = Date.now();
      }
      const elapsed = Date.now() - state.geminiConnectingSince;
      // With google-oauth-compat.mjs bounding every Google exec_command to <=25s auto-yield,
      // a frozen "正在连接 Agentdock" with ZERO DOM change & NO active thinking ("立即回答")
      // for >=65s is genuinely a stuck Gemini frontend stream (NOT a running local command).
      const alertMs = connectingText && !answerNowVisible ? 45000 : 180000;
      const recoverMs = 65000;
      const cooldownOk = Date.now() - state.lastGeminiRecoverAt >= 65000;
      if (elapsed >= alertMs && !state.geminiStuckAlerted) {
        state.geminiStuckAlerted = true;
        const sec = Math.round(elapsed / 1000);
        state.statusText = connectingText
          ? `检测到 Gemini 原生「正在连接 Agentdock」已静默 ${sec} 秒${state.autoRecoverGeminiHang ? '，将在 65s 自动停止并重试（也可立即手动点下方按钮）' : '，可手动点「🔄 停止并重试」'}。`
          : `提示：Gemini 原生 @Agentdock 已无变化 ${sec} 秒。确认真卡死时可手动点「🔄 停止并重试」。`;
        renderHud();
      }
      if (
        state.autoRecoverGeminiHang === true &&
        connectingText &&
        !answerNowVisible &&
        elapsed >= recoverMs &&
        cooldownOk &&
        !state.halted &&
        !state.busy &&
        !state.geminiRecoveryLimitHit &&
        state.geminiStuckRecoveryCount < 2
      ) {
        void recoverGeminiMcpHang(true);
      }
    } else if (state.geminiConnectingSince || state.geminiStuckAlerted || state.geminiLastStreamLen !== -1 || state.geminiLastSnapshotHash) {
      state.geminiConnectingSince = 0;
      state.geminiLastStreamLen = -1;
      state.geminiLastSnapshotHash = '';
      state.geminiStuckAlerted = false;
      state.geminiStuckRecoveryCount = 0;
      state.geminiRecoveryLimitHit = false;
      renderHud();
    }
  }

  function renderHud() {
    if (!state.contextInvalidated && !isCurrentPageEligible()) {
      host.style.display = 'none';
      return;
    }
    host.style.display = '';

    const hasTurns =
      SITE === 'aistudio' &&
      Boolean(document.querySelector('ms-chat-turn, [data-turn-role="Model"], [data-turn-role="User"]'));
    const sysReady = SITE === 'aistudio' && isAiStudioBridgeReady();
    const legacyNativeReady = SITE === 'aistudio' && hasTurns && isAiStudioNativeFcOn();
    const aiReady =
      SITE !== 'aistudio' ||
      ((sysReady || legacyNativeReady) && !state.lastMountError && !state.lastSawThoughtSigError);
    const geminiSkillsActive = SITE === 'gemini' && (isGeminiSkillEditorOpen() || isGeminiSkillsPage());
    const unmountedBlankNewChat = SITE === 'aistudio' && !aiReady && !hasTurns;
    const riskyNativeFc = SITE === 'aistudio' && !sysReady && isAiStudioNativeFcOn();
    const busyElapsedText = state.busy && state.busyStartedAt ? formatElapsedShort(Date.now() - state.busyStartedAt) : '0s';
    const queuedWaitingCount = state.pendingQueue.filter(p => !(state.busy && p.id === state.busyItemId)).length;
    const dotClass = !state.connected || state.lastMountError
      ? 'err'
      : state.busy
        ? 'busy'
        : !state.hasToken || state.toolCount === 0 || unmountedBlankNewChat || riskyNativeFc || state.lastSawThoughtSigError || state.geminiStuckAlerted
          ? 'warn'
          : 'ok';

    if (!state.expanded) {
      const pausedWithWork = state.halted && (state.pendingQueue.length > 0 || state.haltReason === 'loop' || state.haltReason === 'manual');
      const geminiStuck = SITE === 'gemini' && state.geminiStuckAlerted;
      const needMount =
        !pausedWithWork &&
        !geminiStuck &&
        SITE === 'aistudio' &&
        state.connected &&
        state.hasToken &&
        state.toolCount > 0 &&
        (!aiReady || Boolean(state.lastMountError));
      const busyShortTool = state.busyToolLabel
        ? (state.busyToolLabel.length > 22 ? `${state.busyToolLabel.slice(0, 21)}…` : state.busyToolLabel)
        : '执行本机工具中';
      const pillLabel = state.contextInvalidated
        ? '🔄 扩展已更新，请刷新本页'
        : state.legacyZombieDetected
          ? '⚠️ 旧版残留运行中，请按 F5 刷新本页'
          : !state.connected
            ? 'AgentDock 离线'
            : state.busy
              ? `⏳ ${esc(busyShortTool)}${state.autoSteps > 0 && state.busyItemId ? ` · 第 ${state.autoSteps + 1} 步` : ''} · <span id="ad-busy-elapsed">${busyElapsedText}</span>`
              : geminiStuck
            ? '⚠️ Gemini 原生连接卡住'
            : pausedWithWork
              ? state.haltReason === 'loop'
                ? '⚠️ 疑似死循环已暂停'
                : state.haltReason === 'manual'
                  ? '⏸ 已手动暂停'
                  : `⏸ 自动执行已暂停（${state.pendingQueue.length} 待执行）`
              : state.lastMountError
                ? 'AgentDock · 接入失败'
                : needMount
                  ? `AgentDock v${esc(state.version)} · 待接入`
                  : SITE === 'aistudio' && aiReady
                    ? `AgentDock 已就绪 (${state.aiStudioVerifiedCount || state.selectedToolCount || state.toolCount})`
                    : SITE === 'gemini' && geminiSkillsActive
                      ? 'AgentDock · 技能页就绪'
                      : `AgentDock ${state.version ? `v${esc(state.version)}` : ''}`;

      rootEl.innerHTML = `
        <div class="pill" id="openBtn" title="打开 AgentDock 本机控制面板">
          <span class="dot ${state.contextInvalidated || state.legacyZombieDetected ? 'err' : pausedWithWork || geminiStuck ? 'warn' : dotClass}"></span>
          <span>${pillLabel}</span>
          ${state.contextInvalidated || state.legacyZombieDetected ? '<button class="pill-action" id="reloadPageBtn">🔄 刷新本页</button>' : ''}
          ${!state.contextInvalidated && !state.legacyZombieDetected && geminiStuck ? '<button class="pill-action" id="recoverGeminiBtn">🔄 停止并重试</button>' : ''}
          ${!state.contextInvalidated && !state.legacyZombieDetected && !geminiStuck && pausedWithWork ? '<button class="pill-action" id="resumeBtn">▶ 继续执行</button>' : ''}
          ${!state.contextInvalidated && !state.legacyZombieDetected && needMount ? `<button class="pill-action" id="quickMountBtn" ${state.mounting ? 'disabled' : ''}>${state.mounting ? '接入中...' : '⚡ 一键接入'}</button>` : ''}
          ${!state.contextInvalidated && !state.legacyZombieDetected && SITE === 'gemini' && geminiSkillsActive && state.hasToken && !pausedWithWork && !geminiStuck ? `<button class="pill-action" id="quickFillSkillBtn" ${state.mounting ? 'disabled' : ''}>${state.mounting ? '创建中...' : '✨ 一键创建技能'}</button>` : ''}
          ${!state.contextInvalidated && !state.legacyZombieDetected && !pausedWithWork && !geminiStuck && queuedWaitingCount > 0 ? `<span class="count">${queuedWaitingCount}</span>` : ''}
        </div>
      `;
      shadow.getElementById('reloadPageBtn')?.addEventListener('click', e => {
        e.stopPropagation();
        location.reload();
      });
      shadow.getElementById('recoverGeminiBtn')?.addEventListener('click', e => {
        e.stopPropagation();
        void recoverGeminiMcpHang(false);
      });
      shadow.getElementById('resumeBtn')?.addEventListener('click', e => {
        e.stopPropagation();
        resumeAutoRun();
      });
      shadow.getElementById('quickMountBtn')?.addEventListener('click', e => {
        e.stopPropagation();
        void mountAiStudioTools({ enableAutoRun: true, isAuto: false });
      });
      shadow.getElementById('quickFillSkillBtn')?.addEventListener('click', e => {
        e.stopPropagation();
        void autoCreateOrUpdateGeminiSkill({ autoSave: true });
      });
      shadow.getElementById('openBtn')?.addEventListener('click', () => {
        state.expanded = true;
        renderHud();
      });
      return;
    }

    const hasActiveRunningCard = Boolean(state.busy && state.busyItemId && state.pendingQueue.some(p => p.id === state.busyItemId));
    const pendingHeaderLabel = hasActiveRunningCard
      ? queuedWaitingCount > 0
        ? `正在执行 1 · 排队 ${queuedWaitingCount}`
        : '正在执行本机工具'
      : `待执行本机工具 (${state.pendingQueue.length})`;

    const pendingHtml = state.pendingQueue
      .map((item, idx) => {
        const isRunning = Boolean(state.busy && item.id === state.busyItemId);
        return `
      <div class="pending-card${isRunning ? ' running' : ''}">
        <div class="row">
          <strong>${isRunning ? '⏳' : '⚡'} ${esc(item.calls.map(c => c.tool).join(' + '))}</strong>
          ${
            isRunning
              ? `<span class="running-badge">运行中 · <span id="ad-busy-card-elapsed">${busyElapsedText}</span></span>`
              : `<span style="color:#8b949e;font-size:11px;">${item.kind === 'function-call' ? 'Function Call' : 'Tool Block'}</span>`
          }
        </div>
        <pre>${esc(JSON.stringify(item.calls.map(({ tool, arguments: a }) => ({ tool, arguments: a })), null, 2))}</pre>
        <div class="row">
          <button class="primary small" data-exec="${idx}" ${state.busy ? 'disabled' : ''}>${isRunning ? '⏳ 本机执行中...' : '执行并回传结果'}</button>
          ${isRunning ? '' : `<button class="small" data-skip="${idx}">忽略</button>`}
        </div>
      </div>`;
      })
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
             请点击 Chrome 右上角 <strong>AgentDock 蓝绿圆环图标</strong> → 粘贴 <strong>Bearer Token</strong>（Windows/macOS：AgentDock 控制面板；Linux：<code>/etc/agentdock/agentdock.env</code> 里的 <code>AGENTDOCK_AUTH_TOKEN</code>）→ 点击「保存并测试连接」。保存后此处会自动变绿！
           </div>
         </div>`
      : '';

    const aiStudioMountBlock =
      SITE === 'aistudio' && state.hasToken && state.toolCount > 0
        ? `<button class="primary full-btn" id="mountAiStudioBtn" ${state.mounting ? 'disabled' : ''}>
             ${
               state.mounting
                 ? '⏳ 正在自动接入 AI Studio...'
                 : sysReady
                   ? `🔄 重新写入 System Instructions（${state.selectedToolCount || state.toolCount} 个工具）`
                   : `⚡ 一键接入本页 AI Studio（写入 System Instructions + 开自动执行）`
             }
           </button>
           <label class="toggle">
             <input type="checkbox" id="autoAttachChk" ${state.autoAttachAiStudio ? 'checked' : ''} />
             <span>AI Studio 新对话自动接入（免 thought_signature 报错）</span>
           </label>`
        : '';

    const geminiLongRunBlock =
      SITE === 'gemini' && state.hasToken && state.toolCount > 0
        ? `${state.geminiStuckAlerted || isGeminiConnectingToAgentDock() ? '<button class="danger full-btn" id="recoverGeminiPanelBtn">🔄 停止卡住的「正在连接 Agentdock」并重试</button>' : ''}
           <label class="toggle">
             <input type="checkbox" id="autoApproveGeminiChk" ${state.autoApproveGeminiMcp ? 'checked' : ''} />
             <span>原生 @Agentdock 自动点「允许 / 始终允许」</span>
           </label>
           <label class="toggle">
             <input type="checkbox" id="autoRecoverGeminiChk" ${state.autoRecoverGeminiHang ? 'checked' : ''} />
             <span>原生连接卡死自动恢复（仅静默 ≥65s 且非思考中触发）</span>
           </label>
           ${isGeminiSkillsPage() ? `<button class="primary full-btn" id="geminiDirectBtn" ${state.mounting ? 'disabled' : ''}>${state.mounting ? '⏳ 正在同步永久技能...' : `✨ 一键同步永久技能（${state.selectedToolCount || state.toolCount} 工具）`}</button>` : ''}
           ${state.geminiSkillCreated ? '<button class="primary full-btn" id="goGeminiChatBtn">🚀 去 Gemini 对话</button>' : ''}`
        : '';

    const uiInputOk = Boolean(findPromptInput());
    const uiHealthLine = `<div style="font-size:10px;color:#8b949e;display:flex;justify-content:space-between;"><span>页面语义适配：输入框 ${uiInputOk ? '✓' : '剪贴板降级'}</span><span>MCP 传输层：0 DOM 依赖</span></div>`;

    const stepSummary = state.maxAutoSteps === 0
      ? `自动执行循环（已跑 ${state.autoSteps} 步 · 无上限）`
      : `自动执行循环 (${state.autoSteps}/${state.maxAutoSteps})`;

    rootEl.innerHTML = `
      <div class="panel">
        <div class="top">
          <div class="top-left">
            <span class="dot ${dotClass}"></span>
            <span>AgentDock · ${SITE === 'aistudio' ? 'AI Studio' : 'Gemini Web'}${EXT_VERSION ? ` · v${esc(EXT_VERSION)}` : ''}</span>
          </div>
          <div class="top-btns">
            <button class="small" id="refreshBtn" title="重新检测本机 AgentDock">刷新</button>
            <button class="small" id="closeBtn">收起</button>
          </div>
        </div>

        <div class="status">${esc(state.statusText)}${state.busy ? `（已耗时 <span id="ad-busy-status-elapsed">${busyElapsedText}</span>）` : ''}</div>
        ${uiHealthLine}
        ${state.contextInvalidated ? '<button class="primary full-btn" id="reloadPanelBtn">🔄 刷新本页以加载新版扩展</button>' : ''}
        ${!state.contextInvalidated && state.legacyZombieDetected ? '<div class="pending-card" style="border-color:#f8514988;color:#ffa198;"><strong>⚠️ 检测到本标签页仍残留旧版扩展定时脚本</strong><div style="font-size:11px;line-height:1.45;color:#e6edf3;">Chrome 刷新扩展不会停止旧版在已打开标签页里创建的后台定时器（可能导致旧版继续自动停止/发重试）。请点击下方按钮或按一次 F5 彻底清除，以后升级将全自动静默回收。</div><button class="danger full-btn" id="reloadPanelBtn">🔄 立即刷新本页彻底清除旧版残留</button></div>' : ''}
        ${warnBanner}
        ${aiStudioMountBlock}
        ${geminiLongRunBlock}

        <div class="row">
          <label class="toggle">
            <input type="checkbox" id="autoRunChk" ${state.autoRun ? 'checked' : ''} />
            <span>${stepSummary}</span>
          </label>
          <button class="${state.halted ? 'primary' : 'danger'} small" id="haltBtn">${state.halted ? '▶ 继续执行' : '紧急停止'}</button>
        </div>

        <div class="grid">
          <button id="injectPromptBtn">${SITE === 'aistudio' ? '📋 填入配置测试提问' : '⚡ 备用：单次直连'}</button>
          <button id="copyFnBtn">${SITE === 'gemini' ? '✨ 备用：直连技能' : '🧩 复制函数 JSON'}</button>
          <button id="selfTestBtn">🧪 本机环境自检</button>
          <button id="scanNowBtn">🔍 扫描当前回复</button>
        </div>

        ${state.pendingQueue.length > 0 ? `<div class="row"><div class="section-title">${pendingHeaderLabel}</div>${queuedWaitingCount > 0 ? '<button class="small" id="clearQueueBtn">清空队列</button>' : ''}</div>${pendingHtml}` : ''}

        ${histHtml ? `<div class="section-title">最近执行记录</div><div class="hist">${histHtml}</div>` : ''}
      </div>
    `;

    shadow.getElementById('reloadPanelBtn')?.addEventListener('click', () => location.reload());
    shadow.getElementById('closeBtn')?.addEventListener('click', () => {
      state.expanded = false;
      renderHud();
    });
    shadow.getElementById('refreshBtn')?.addEventListener('click', () => void pingHost(true));
    shadow.getElementById('mountAiStudioBtn')?.addEventListener('click', () => {
      void mountAiStudioTools({ enableAutoRun: true, isAuto: false });
    });
    shadow.getElementById('geminiDirectBtn')?.addEventListener('click', () => {
      void startOneClickGeminiSkillFlow();
    });
    shadow.getElementById('goGeminiChatBtn')?.addEventListener('click', () => {
      location.href = 'https://gemini.google.com/app';
    });
    shadow.getElementById('recoverGeminiPanelBtn')?.addEventListener('click', () => {
      void recoverGeminiMcpHang(false);
    });
    shadow.getElementById('autoAttachChk')?.addEventListener('change', async e => {
      state.autoAttachAiStudio = e.target.checked;
      await sendBg({ type: 'SET_AUTO_ATTACH', autoAttachAiStudio: state.autoAttachAiStudio }).catch(() => {});
      if (state.autoAttachAiStudio) maybeAutoAttachAiStudio();
    });
    shadow.getElementById('autoApproveGeminiChk')?.addEventListener('change', async e => {
      state.autoApproveGeminiMcp = e.target.checked;
      await sendBg({ type: 'SET_AUTO_APPROVE_GEMINI', autoApproveGeminiMcp: state.autoApproveGeminiMcp }).catch(() => {});
      if (state.autoApproveGeminiMcp) tryAutoApproveGeminiMcp();
    });
    shadow.getElementById('autoRecoverGeminiChk')?.addEventListener('change', async e => {
      state.autoRecoverGeminiHang = e.target.checked;
      await sendBg({ type: 'SET_AUTO_RECOVER_GEMINI', autoRecoverGeminiHang: state.autoRecoverGeminiHang }).catch(() => {});
    });
    shadow.getElementById('autoRunChk')?.addEventListener('change', async e => {
      state.autoRun = e.target.checked;
      state.halted = false;
      state.haltReason = '';
      state.autoSteps = 0;
      state.repeatSignature = '';
      state.repeatStreak = 0;
      await sendBg({ type: 'SET_AUTO_RUN', autoRun: state.autoRun }).catch(() => {});
      renderHud();
      if (state.autoRun && state.pendingQueue.length > 0) void processNextPending(true);
    });
    shadow.getElementById('haltBtn')?.addEventListener('click', () => {
      if (state.halted) {
        resumeAutoRun();
        return;
      }
      state.halted = true;
      state.haltReason = 'manual';
      state.statusText = '已手动紧急暂停自动执行（仅当你点击「▶ 继续执行」时恢复）。';
      renderHud();
    });
    shadow.getElementById('injectPromptBtn')?.addEventListener('click', async () => {
      try {
        if (SITE === 'aistudio' && state.connected && state.hasToken && state.toolCount > 0) {
          if (!isAiStudioBridgeReady()) {
            const mounted = await mountAiStudioTools({ enableAutoRun: true, isAuto: false });
            if (!mounted) return;
          }
          const inp = findPromptInput();
          const curVal = (inp?.value ?? inp?.textContent ?? '').trim();
          const testPrompt = '输出一下我的计算机配置';
          if (inp && (!curVal || curVal.includes('【本机协作格式约定】') || curVal.includes('Function Calling'))) {
            setInputValue(inp, testPrompt);
            state.statusText = `System Instructions 桥接已就绪（${state.aiStudioVerifiedCount || state.selectedToolCount} 个工具）！已填入测试提问，按 Ctrl+Enter 或点 Run 即可自动执行并用中文回复。`;
          } else {
            const sysRes = await sendBg({ type: 'GET_SYSTEM_PROMPT', mode: 'system' });
            await navigator.clipboard.writeText(sysRes.prompt);
            state.statusText = `System Instructions 桥接已就绪（${sysRes.toolCount} 个工具），直接提问按 Ctrl+Enter 即可！（完整系统指令已复制到剪贴板）`;
          }
          renderHud();
          return;
        }

        if (SITE === 'gemini' && isGeminiSkillEditorOpen()) {
          await autoCreateOrUpdateGeminiSkill({ autoSave: true });
          return;
        }
        if (SITE === 'gemini') {
          await enableGeminiDirectBridge();
          return;
        }

        const res = await sendBg({ type: 'GET_SYSTEM_PROMPT' });
        const inp = findPromptInput();
        if (inp && setInputValue(inp, res.prompt)) {
          state.statusText = `已将 ${res.toolCount} 个本机工具的直连提示词填入输入框（不走云端中转、无需点「允许」），点击发送即可启用！`;
        } else {
          await navigator.clipboard.writeText(res.prompt);
          state.statusText = `已复制控制提示词到剪贴板（${res.toolCount} 个工具），请直接粘贴到对话或 Gemini 技能指令。`;
        }
      } catch (err) {
        state.statusText = `注入失败：${err.message}`;
      }
      renderHud();
    });
    shadow.getElementById('copyFnBtn')?.addEventListener('click', async () => {
      if (SITE === 'gemini') {
        void startOneClickGeminiSkillFlow();
        return;
      }
      try {
        const res = await sendBg({ type: 'GET_AI_STUDIO_JSON' });
        await navigator.clipboard.writeText(res.json);
        state.statusText = `已复制 ${res.count} 个备用函数声明 JSON（仅推荐 Gemini 3.x；Gemini 4 请使用上方 System Instructions 一键接入以避开 thought_signature 报错）。`;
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
      if (SITE === 'gemini') tryAutoApproveGeminiMcp();
      if (state.pendingQueue.length === 0) {
        state.statusText = '当前页面未发现新的未执行工具调用块。';
        renderHud();
      }
    });

    shadow.getElementById('clearQueueBtn')?.addEventListener('click', () => {
      state.pendingQueue = state.busy && state.busyItemId
        ? state.pendingQueue.filter(p => p.id === state.busyItemId)
        : [];
      state.statusText = '已清空待执行队列。';
      renderHud();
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

  // Auto-refresh HUD status immediately when user saves Bearer Token or settings in popup
  try {
    storageChangeListener = (changes, area) => {
      if (area === 'local' && (changes.token || changes.mcpUrl || changes.preset || changes.autoRun || changes.autoAttachAiStudio || changes.autoApproveGeminiMcp || changes.autoRecoverGeminiHang || changes.maxAutoSteps)) {
        void pingHost();
      }
    };
    chrome.storage?.onChanged?.addListener(storageChangeListener);
  } catch {}

  function getAiStudioSelectedModelText() {
    const { modelId, modelTitle } = getAiStudioModelMeta();
    return `${modelId} ${modelTitle}`.trim().slice(0, 160);
  }

  function hasAiStudioModelUnavailableBanner() {
    const turns = document.querySelectorAll('ms-chat-turn, .model-prompt-container, [data-turn-role="Model"]');
    if (turns.length === 0) return false;
    const lastTurn = turns[turns.length - 1];
    return /Model isn't available right now/i.test(lastTurn?.textContent || '');
  }

  function hasAiStudioThoughtSignatureBanner() {
    // O(1) tail scan: inspect only the latest 2 turns + active alerts/snackbars so 800k-token threads never lag!
    const allTurns = document.querySelectorAll('ms-chat-turn, .model-prompt-container, [data-turn-role="Model"]');
    const tailTurns = [];
    for (let i = Math.max(0, allTurns.length - 2); i < allTurns.length; i++) {
      tailTurns.push(allTurns[i]);
    }
    const alerts = document.querySelectorAll('[role="alert"], .mat-mdc-snack-bar-container, .error-message');
    return [...tailTurns, ...alerts].some(el => /missing a thought_signature/i.test(el?.textContent || ''));
  }

  function tryRecoverAiStudioUrlContextCard() {
    if (SITE !== 'aistudio' || state.contextInvalidated || state.busy || state.halted || isModelStreaming()) return false;
    if (Date.now() - state.lastUrlContextAutoEnableAt < 4000) return false;
    // AI Studio blocks a turn with an "Enable URL Context" card when <agentdock_result> stdout contains http(s) URLs while URL context is OFF
    const allBtns = [...document.querySelectorAll('button')];
    const enableBtn = allBtns.find(
      b =>
        isVisible(b) &&
        !b.disabled &&
        !b.closest('#agentdock-bridge-host') &&
        /^(?:Enable URL Context|启用\s*URL\s*(?:上下文|Context))$/i.test((b.textContent || '').replace(/\s+/g, ' ').trim())
    );
    if (!enableBtn) return false;
    state.lastUrlContextAutoEnableAt = Date.now();
    enableBtn.click();
    state.statusText = '检测到 AI Studio 因命令输出含 URL 弹出 Enable URL Context，已自动开启 URL Context 并继续...';
    renderHud();
    // If enabling URL Context doesn't auto-rerun within 900ms, click the latest Rerun button so the turn resumes automatically
    setTimeout(() => {
      if (isModelStreaming() || state.halted || state.contextInvalidated) return;
      const reruns = [...document.querySelectorAll('button[aria-label*="Rerun" i], button[aria-label*="重新运行"]')].filter(
        b => isVisible(b) && !b.disabled && !b.closest('#agentdock-bridge-host')
      );
      if (reruns.length > 0) {
        reruns[reruns.length - 1].click();
      }
    }, 900);
    return true;
  }

  // Watch AI Studio SPA navigation, model switching & bridge state in real time
  if (SITE === 'aistudio') {
    let lastEligibleState = isCurrentPageEligible();
    state.lastObservedModel = getAiStudioSelectedModelText();
    state.watcherTimerId = setInterval(() => {
      if (selfDestructIfOrphaned()) return;
      const urlChanged = location.href !== state.lastObservedUrl;
      const curModel = getAiStudioSelectedModelText();
      const modelChanged = Boolean(curModel && curModel !== state.lastObservedModel);
      if (curModel) state.lastObservedModel = curModel;

      if (urlChanged) {
        const prevPath = (() => {
          try { return new URL(state.lastObservedUrl).pathname; } catch { return ''; }
        })();
        const isFirstSaveOfNewChat =
          /\/prompts\/new_chat\b/i.test(prevPath) &&
          /\/prompts\/[^/]+$/i.test(location.pathname) &&
          !/\/prompts\/new_chat\b/i.test(location.pathname);
        if (!isFirstSaveOfNewChat) {
          state.navGeneration++;
          state.navBootstrappedUntil = Date.now() + 2500;
          state.autoSteps = 0;
          state.repeatSignature = '';
          state.repeatStreak = 0;
          state.pendingQueue = [];
          scanForToolCalls(true);
          if (state.navBootstrapTimer) clearTimeout(state.navBootstrapTimer);
          state.navBootstrapTimer = setTimeout(() => {
            state.navBootstrapTimer = null;
            scanForToolCalls(true);
          }, 1100);
          state.lastRealUserTurnCount = [...document.querySelectorAll('[data-turn-role="User"], user-query')].filter(
            el => !String(el.textContent || '').includes('<agentdock_result')
          ).length;
          if (state.haltReason === 'cap' || state.haltReason === 'loop') {
            state.halted = false;
            state.haltReason = '';
          }
        }
      }
      if (urlChanged || modelChanged) {
        state.lastObservedUrl = location.href;
        state.aiStudioVerifiedCount = 0;
        state.lastMountError = '';
        state.lastSawModelUnavailable = false;
        state.lastSawThoughtSigError = false;
        if (modelChanged || /\/prompts\/new_chat\b/i.test(location.pathname)) {
          state.autoAttachAttemptedUrls.delete(`${location.pathname}${location.search}`);
        }
      }

      const eligibleNow = isCurrentPageEligible();
      if (eligibleNow !== lastEligibleState || urlChanged || modelChanged) {
        lastEligibleState = eligibleNow;
        renderHud();
      }
      if (!eligibleNow) return;
      const sysReady = isAiStudioBridgeReady();
      const nextMode = sysReady ? 'system' : isAiStudioNativeFcOn() ? 'native' : '';
      const fnActive = isAiStudioFunctionCallingActive();
      if (fnActive !== state.aiStudioFnActive || nextMode !== state.aiStudioBridgeMode) {
        state.aiStudioFnActive = fnActive;
        state.aiStudioBridgeMode = nextMode;
        if (sysReady && state.aiStudioVerifiedCount === 0) {
          state.aiStudioVerifiedCount = state.selectedToolCount || state.toolCount;
        } else if (!fnActive) {
          state.aiStudioVerifiedCount = 0;
        }
        renderHud();
      }
      const thoughtSigNow = hasAiStudioThoughtSignatureBanner();
      if (thoughtSigNow && !state.lastSawThoughtSigError) {
        state.lastSawThoughtSigError = true;
        state.statusText =
          '检测到 Google AI Studio 的 Gemini 4 原生 Function Calling 已知前端 Bug（missing thought_signature）。请点击页面上方「+」新建空白对话，本扩展会自动改用 System Instructions 稳定模式，彻底绕过该报错！';
        state.expanded = true;
        renderHud();
      } else if (!thoughtSigNow && state.lastSawThoughtSigError) {
        state.lastSawThoughtSigError = false;
      }
      const unavailableNow = hasAiStudioModelUnavailableBanner();
      if (unavailableNow && !state.lastSawModelUnavailable) {
        state.lastSawModelUnavailable = true;
        state.statusText =
          '提示：本机 19 个工具已正常就绪！页面红字是 Google 云端当前所选模型（如 Gemini 4 Neon）算力拥堵返回 HTTP 503，并非本机连接故障。请点上方「+」新建对话切换其他模型（如 Gemini 4 Hydrogen），或稍后重试 / 在 Gemini 网页版使用 Neon High。';
        state.expanded = true;
        renderHud();
      } else if (!unavailableNow && state.lastSawModelUnavailable) {
        state.lastSawModelUnavailable = false;
      }
      if (urlChanged || modelChanged || !sysReady) {
        maybeAutoAttachAiStudio();
      }
      // Long-horizon safety net: recover Enable URL Context card & re-scan when idle
      compactBridgeNodes();
      if (Date.now() - state.bootstrappedAt >= 2500 && state.autoRun && !state.halted && !state.busy && !isModelStreaming()) {
        if (!tryRecoverAiStudioUrlContextCard()) {
          scanForToolCalls(false);
        }
      }
    }, 1500);
  } else {
    // Gemini Web real-time watcher: SPA route changes, Skill editor toggle, native MCP "Allow" auto-approve, hang watchdog & long-horizon heartbeat
    let lastSkillEditorState = false;
    state.watcherTimerId = setInterval(() => {
      if (selfDestructIfOrphaned()) return;
      if (location.href !== state.lastObservedUrl) {
        const prevPath = (() => {
          try { return new URL(state.lastObservedUrl).pathname; } catch { return ''; }
        })();
        const isFirstSaveOfNewGeminiChat = isSameConversationPath(prevPath, location.pathname) && prevPath !== location.pathname;
        state.lastObservedUrl = location.href;
        if (!isFirstSaveOfNewGeminiChat) {
          state.navGeneration++;
          state.navBootstrappedUntil = Date.now() + 2500;
          state.autoSteps = 0;
          state.repeatSignature = '';
          state.repeatStreak = 0;
          state.geminiConnectingSince = 0;
          state.geminiLastStreamLen = -1;
          state.geminiLastSnapshotHash = '';
          state.geminiStuckAlerted = false;
          state.geminiStuckRecoveryCount = 0;
          state.geminiRecoveryLimitHit = false;
          state.lastGeminiRecoverAt = 0;
          state.pendingQueue = [];
          // Mark all historical code blocks in the newly opened chat as seen so switching chats NEVER re-executes old turns!
          scanForToolCalls(true);
          if (state.navBootstrapTimer) clearTimeout(state.navBootstrapTimer);
          state.navBootstrapTimer = setTimeout(() => {
            state.navBootstrapTimer = null;
            scanForToolCalls(true);
            compactBridgeNodes();
          }, 1100);
          state.lastRealUserTurnCount = [...document.querySelectorAll('user-query')].filter(
            el => !String(el.textContent || '').includes('<agentdock_result')
          ).length;
          if (state.haltReason === 'cap' || state.haltReason === 'loop') {
            state.halted = false;
            state.haltReason = '';
          }
        }
        renderHud();
      }
      if (!isCurrentPageEligible()) return;
      const skillOpenNow = isGeminiSkillEditorOpen();
      if (skillOpenNow !== lastSkillEditorState) {
        lastSkillEditorState = skillOpenNow;
        renderHud();
      }
      if (Date.now() - state.bootstrappedAt >= 2500 && !state.contextInvalidated) {
        compactBridgeNodes();
        void maybeConsumePendingGeminiSkill();
        checkGeminiMcpHang();
        tryAutoApproveGeminiMcp();
        if (state.autoRun && !state.halted && !state.busy && !isModelStreaming()) {
          scanForToolCalls(false);
        }
      }
    }, 1500);
  }

  // Bootstrap: ignore pre-existing blocks in already-open chat history
  bootstrapTimer = setTimeout(() => {
    bootstrapTimer = null;
    scanForToolCalls(true);
    compactBridgeNodes();
    void pingHost();
  }, 1500);

  let lastEligCheckAt = 0;
  const observer = new MutationObserver(() => {
    if (selfDestructIfOrphaned()) return;
    const now = Date.now();
    if (now - lastEligCheckAt >= 300) {
      lastEligCheckAt = now;
      if (!isCurrentPageEligible()) {
        if (host.style.display !== 'none') renderHud();
        return;
      }
      if (host.style.display === 'none') renderHud();
    }
    if (now - state.bootstrappedAt < 2500) return;
    if (!isCurrentPageEligible()) return;
    if (isModelStreaming()) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => scanForToolCalls(false), 1200);
  });
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true });

  renderHud();
})();
