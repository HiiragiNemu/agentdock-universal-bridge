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
    autoAttachAiStudio: true,
    maxAutoSteps: 30,
    haltReason: '', // 'cap' (consecutive auto-step limit) | 'manual' (emergency stop)
    lastRealUserTurnCount: 0,
    autoSteps: 0,
    busy: false,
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
      // IMPORTANT: Never use substring `button[aria-label*="Stop" i]`!
      // Every active Function Call card in edit mode renders `<button aria-label="Stop editing">` (`[✓]`),
      // and code blocks render `aria-label="Stop preview"`, which would falsely report streaming forever!
      const exactStop = document.querySelector(
        'ms-run-button button[aria-label="Stop" i], button[aria-label="Stop generating" i], button[aria-label="停止生成"]'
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
      'button[aria-label="Stop response" i], button[aria-label="Stop" i], button[aria-label="停止回答"], button[aria-label="停止"], .stop-icon'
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
          el =>
            isVisible(el) &&
            !el.disabled &&
            !el.closest(
              '#agentdock-bridge-host, ms-system-instructions, ms-sliding-right-panel, .ms-sliding-right-panel-dialog, mat-dialog-container, ms-edit-function-declarations-dialog'
            )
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

    // Detect if the user sent a brand-new real message (not an <agentdock_result> auto-reply):
    // automatically reset consecutive auto-step counter & lift cap-induced pause regardless of how they sent it!
    const realUserTurns = [...document.querySelectorAll('[data-turn-role="User"], user-query')].filter(
      el => !String(el.textContent || '').includes('<agentdock_result')
    ).length;
    if (bootstrapOnly) {
      state.lastRealUserTurnCount = realUserTurns;
    } else if (realUserTurns > state.lastRealUserTurnCount) {
      state.lastRealUserTurnCount = realUserTurns;
      state.autoSteps = 0;
      if (state.halted && state.haltReason === 'cap') {
        state.halted = false;
        state.haltReason = '';
      }
      if (state.pendingQueue.length > 0) {
        state.pendingQueue = [];
      }
    }

    const batchFencedCalls = [];
    const batchFencedHashes = [];
    for (const codeEl of codeNodes) {
      if (isInsideUserTurn(codeEl)) continue;
      // Skip AI Studio native function-call argument blocks and private Thought accordion drafts!
      if (codeEl.closest('ms-function-call-chunk, ms-applet-function-call-chunk, ms-thought-chunk, .thought-container')) continue;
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

      const looksLikeBridge =
        langHint.includes('agentdock-tool') ||
        headerText.includes('agentdock-tool') ||
        (raw.startsWith('{') && raw.includes('"tool"') && raw.includes('"arguments"')) ||
        (raw.startsWith('[') && raw.includes('"tool"') && raw.includes('"arguments"'));

      if (!looksLikeBridge) continue;
      const calls = parseToolBlockJson(raw);
      if (!calls) continue;

      const hash = `fenced-${stableHash(raw)}`;
      if (hasSeenOnNode(blockContainer, hash)) continue;
      markSeenOnNode(blockContainer, hash);

      if (!bootstrapOnly) {
        batchFencedCalls.push(...calls);
        batchFencedHashes.push(hash);
      }
    }
    if (batchFencedCalls.length > 0) {
      const batchId = `${batchFencedHashes[0]}-${state.nextItemSeq++}`;
      state.pendingQueue.push({ id: batchId, kind: 'fenced', calls: batchFencedCalls });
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
      state.haltReason = 'cap';
      state.statusText = `本轮已连续自动执行 ${state.maxAutoSteps} 步，为安全起见已暂停（${state.pendingQueue.length} 个待执行）。点「▶ 继续执行」即可接着跑；你发送新消息时也会自动重置计数。`;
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
          responseInput: call.responseInput || item.responseInput,
          container: call.container || item.container,
        });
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
            if (SITE === 'aistudio') {
              // Wait for AI Studio's ms-run-button to flip from "Add +" (.showing-add) / aria-disabled="true" to active "Run"
              const tryRunAiStudio = attempt => {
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
                if (attempt < 14) {
                  setTimeout(() => tryRunAiStudio(attempt + 1), 120);
                } else {
                  clickSendButton();
                }
              };
              setTimeout(() => tryRunAiStudio(0), 180);
            } else {
              // Give Gemini's input bar ~350ms to swap the mic icon for the Send button
              setTimeout(() => clickSendButton(), 350);
            }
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
      // Drain remaining queued calls only when we did NOT just trigger a new model turn (avoid colliding with streaming!)
      const justSubmittedFencedTurn = item.kind === 'fenced' && state.autoSubmit;
      if (
        !justSubmittedFencedTurn &&
        isAuto &&
        state.autoRun &&
        !state.halted &&
        state.pendingQueue.length > 0 &&
        state.autoSteps < state.maxAutoSteps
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
    state.statusText = state.pendingQueue.length > 0
      ? `已恢复自动执行，正在继续处理 ${state.pendingQueue.length} 个待执行工具...`
      : '已恢复自动执行并重置步数计数。';
    renderHud();
    if (state.autoRun && state.pendingQueue.length > 0) void processNextPending(true);
  }

  // A genuine (user-typed) new message starts a fresh task turn:
  // reset the consecutive auto-step counter, lift a cap-induced pause and drop stale queued blocks from older turns.
  // Our own synthetic submits (isTrusted === false) and <agentdock_result> replies never trigger this.
  function handleGenuineUserSend({ allowEmpty = false } = {}) {
    if (!allowEmpty) {
      const inp = findPromptInput();
      const val = String(inp?.value ?? inp?.textContent ?? '').trim();
      if (!val || val.includes('<agentdock_result')) return;
    }
    const hadStale = state.pendingQueue.length;
    state.autoSteps = 0;
    state.pendingQueue = [];
    if (state.halted && state.haltReason === 'cap') {
      state.halted = false;
      state.haltReason = '';
    }
    if (hadStale) state.statusText = `检测到你发送了新消息：已重置自动步数并清理 ${hadStale} 个旧的待执行块。`;
    renderHud();
  }

  const USER_SEND_BUTTON_SELECTOR =
    SITE === 'aistudio'
      ? 'ms-run-button button, button[aria-label="Run" i], button[aria-label*="Rerun" i], button[aria-label*="重新运行"]'
      : 'button[aria-label*="Send" i], button[aria-label*="发送"], button.send-button';
  document.addEventListener(
    'click',
    e => {
      if (!e.isTrusted) return;
      const btn = e.target?.closest?.(USER_SEND_BUTTON_SELECTOR);
      if (!btn || btn.closest('#agentdock-bridge-host')) return;
      const isRerun = /rerun|重新运行/i.test(btn.getAttribute('aria-label') || '');
      handleGenuineUserSend({ allowEmpty: isRerun });
    },
    true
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
    true
  );

  async function refreshContentState() {
    try {
      const res = await sendBg({ type: 'GET_CONTENT_STATE' });
      state.hasToken = Boolean(res.config?.hasToken);
      state.autoRun = Boolean(res.config?.autoRun);
      state.autoSubmit = res.config?.autoSubmit !== false;
      state.autoAttachAiStudio = res.config?.autoAttachAiStudio !== false;
      state.maxAutoSteps = Number(res.config?.maxAutoSteps) || 30;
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

  const AI_STUDIO_BRIDGE_MARKER = '[AgentDock Local Windows Bridge]';

  function getAiStudioToolControls() {
    return {
      sysCardBtn: document.querySelector(
        'button.system-instructions-card, button[aria-label="System instructions"], button[aria-label*="系统指令"]'
      ),
      fnSwitch: document.querySelector(
        'button[role="switch"][aria-label="Function calling"], ms-run-settings-slide-toggle[toggleclass="function-calling-toggle"] button[role="switch"]'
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
    return /\/prompts\/new_chat\b/i.test(location.pathname) || location.pathname === '/' || location.pathname === '/prompts';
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
          'button[aria-label*="Toggle run settings" i], button[aria-label*="Run settings" i]'
        );
        if (openSettingsBtn && isVisible(openSettingsBtn)) {
          openSettingsBtn.click();
          await sleepMs(350);
          ctrls = getAiStudioToolControls();
        }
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

      // 3. Write AgentDock Local Windows Bridge instructions into System instructions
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

  async function pingHost() {
    try {
      const res = await sendBg({ type: 'PING_AND_LIST' });
      state.connected = Boolean(res.health?.ok);
      state.version = res.health?.version || '';
      state.toolCount = res.toolCount || 0;
      state.selectedToolCount = res.selectedToolCount || 0;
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
    const hasTurns =
      SITE === 'aistudio' &&
      Boolean(document.querySelector('ms-chat-turn, [data-turn-role="Model"], [data-turn-role="User"]'));
    const sysReady = SITE === 'aistudio' && isAiStudioBridgeReady();
    const legacyNativeReady = SITE === 'aistudio' && hasTurns && isAiStudioNativeFcOn();
    const aiReady =
      SITE !== 'aistudio' ||
      ((sysReady || legacyNativeReady) && !state.lastMountError && !state.lastSawThoughtSigError);
    const dotClass = !state.connected || state.lastMountError
      ? 'err'
      : !state.hasToken || state.toolCount === 0 || !aiReady
        ? 'warn'
        : 'ok';

    if (!state.expanded) {
      const pausedWithWork = state.halted && state.pendingQueue.length > 0;
      const needMount =
        !pausedWithWork &&
        SITE === 'aistudio' &&
        state.connected &&
        state.hasToken &&
        state.toolCount > 0 &&
        (!aiReady || Boolean(state.lastMountError));
      const pillLabel = !state.connected
        ? 'AgentDock 离线'
        : pausedWithWork
          ? `⏸ 自动执行已暂停（${state.pendingQueue.length} 个待执行）`
          : state.lastMountError
            ? 'AgentDock · 接入失败'
            : needMount
              ? `AgentDock v${esc(state.version)} · 待接入`
              : SITE === 'aistudio' && aiReady
                ? `AgentDock 已就绪 (${state.aiStudioVerifiedCount || state.selectedToolCount || state.toolCount})`
                : `AgentDock ${state.version ? `v${esc(state.version)}` : ''}`;

      rootEl.innerHTML = `
        <div class="pill" id="openBtn" title="打开 AgentDock 本机控制面板">
          <span class="dot ${pausedWithWork ? 'warn' : dotClass}"></span>
          <span>${pillLabel}</span>
          ${pausedWithWork ? '<button class="pill-action" id="resumeBtn">▶ 继续执行</button>' : ''}
          ${needMount ? `<button class="pill-action" id="quickMountBtn" ${state.mounting ? 'disabled' : ''}>${state.mounting ? '接入中...' : '⚡ 一键接入'}</button>` : ''}
          ${!pausedWithWork && state.pendingQueue.length > 0 ? `<span class="count">${state.pendingQueue.length}</span>` : ''}
        </div>
      `;
      shadow.getElementById('resumeBtn')?.addEventListener('click', e => {
        e.stopPropagation();
        resumeAutoRun();
      });
      shadow.getElementById('quickMountBtn')?.addEventListener('click', e => {
        e.stopPropagation();
        void mountAiStudioTools({ enableAutoRun: true, isAuto: false });
      });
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
        <pre>${esc(JSON.stringify(item.calls.map(({ tool, arguments: a }) => ({ tool, arguments: a })), null, 2))}</pre>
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
        ${aiStudioMountBlock}

        <div class="row">
          <label class="toggle">
            <input type="checkbox" id="autoRunChk" ${state.autoRun ? 'checked' : ''} />
            <span>自动执行循环 (${state.autoSteps}/${state.maxAutoSteps})</span>
          </label>
          <button class="${state.halted ? 'primary' : 'danger'} small" id="haltBtn">${state.halted ? '▶ 继续执行' : '紧急停止'}</button>
        </div>

        <div class="grid">
          <button id="injectPromptBtn">${SITE === 'aistudio' ? '📋 填入配置测试提问' : '📋 注入控制提示词'}</button>
          <button id="copyFnBtn">🧩 复制函数 JSON</button>
          <button id="selfTestBtn">🧪 本机环境自检</button>
          <button id="scanNowBtn">🔍 扫描当前回复</button>
        </div>

        ${state.pendingQueue.length > 0 ? `<div class="row"><div class="section-title">待执行本机工具 (${state.pendingQueue.length})</div><button class="small" id="clearQueueBtn">清空队列</button></div>${pendingHtml}` : ''}

        ${histHtml ? `<div class="section-title">最近执行记录</div><div class="hist">${histHtml}</div>` : ''}
      </div>
    `;

    shadow.getElementById('closeBtn')?.addEventListener('click', () => {
      state.expanded = false;
      renderHud();
    });
    shadow.getElementById('refreshBtn')?.addEventListener('click', () => void pingHost());
    shadow.getElementById('mountAiStudioBtn')?.addEventListener('click', () => {
      void mountAiStudioTools({ enableAutoRun: true, isAuto: false });
    });
    shadow.getElementById('autoAttachChk')?.addEventListener('change', async e => {
      state.autoAttachAiStudio = e.target.checked;
      await sendBg({ type: 'SET_AUTO_ATTACH', autoAttachAiStudio: state.autoAttachAiStudio }).catch(() => {});
      if (state.autoAttachAiStudio) maybeAutoAttachAiStudio();
    });
    shadow.getElementById('autoRunChk')?.addEventListener('change', async e => {
      state.autoRun = e.target.checked;
      state.halted = false;
      state.autoSteps = 0;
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
      state.statusText = '已紧急暂停自动执行。';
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
      if (state.pendingQueue.length === 0) {
        state.statusText = '当前页面未发现新的未执行工具调用块。';
        renderHud();
      }
    });

    shadow.getElementById('clearQueueBtn')?.addEventListener('click', () => {
      state.pendingQueue = [];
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
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && (changes.token || changes.mcpUrl || changes.preset || changes.autoRun || changes.autoAttachAiStudio || changes.maxAutoSteps)) {
        void pingHost();
      }
    });
  } catch {}

  function getAiStudioSelectedModelText() {
    const el = document.querySelector('ms-model-selector .model-selector-card, ms-model-selector');
    return (el?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  function hasAiStudioModelUnavailableBanner() {
    const turns = document.querySelectorAll('ms-chat-turn, .model-prompt-container, [data-turn-role="Model"]');
    if (turns.length === 0) return false;
    const lastTurn = turns[turns.length - 1];
    return /Model isn't available right now/i.test(lastTurn?.textContent || '');
  }

  function hasAiStudioThoughtSignatureBanner() {
    const targets = [
      ...document.querySelectorAll('ms-chat-turn, .model-prompt-container, [data-turn-role="Model"], [role="alert"], .mat-mdc-snack-bar-container, .error-message'),
    ];
    return targets.some(el => /missing a thought_signature/i.test(el?.textContent || ''));
  }

  // Watch AI Studio SPA navigation, model switching & bridge state in real time
  if (SITE === 'aistudio') {
    state.lastObservedModel = getAiStudioSelectedModelText();
    setInterval(() => {
      const urlChanged = location.href !== state.lastObservedUrl;
      const curModel = getAiStudioSelectedModelText();
      const modelChanged = Boolean(curModel && state.lastObservedModel && curModel !== state.lastObservedModel);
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
          state.autoSteps = 0;
          state.pendingQueue = [];
          state.lastRealUserTurnCount = [...document.querySelectorAll('[data-turn-role="User"], user-query')].filter(
            el => !String(el.textContent || '').includes('<agentdock_result')
          ).length;
          if (state.haltReason === 'cap') {
            state.halted = false;
            state.haltReason = '';
          }
        }
      }
      if (urlChanged || modelChanged) {
        state.lastObservedUrl = location.href;
        state.aiStudioVerifiedCount = 0;
        state.lastSawModelUnavailable = false;
        state.lastSawThoughtSigError = false;
        if (modelChanged || /\/prompts\/new_chat\b/i.test(location.pathname)) {
          state.autoAttachAttemptedUrls.delete(`${location.pathname}${location.search}`);
        }
      }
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
          '检测到 Google AI Studio 的 Gemini 4 原生 Function Calling 已知前端 Bug（missing thought_signature）。请点击页面上方「+」新建空白对话，本扩展 v1.1.0 会自动改用 System Instructions 稳定模式，彻底绕过该报错！';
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
    }, 1500);
  }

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
