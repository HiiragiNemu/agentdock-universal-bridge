/**
 * Schema normalization & protocol helpers for Google AI Studio Function Calling
 * and Gemini Web MCP compatibility. Zero external dependencies; runs in both
 * Node.js and Chrome Manifest V3 Service Workers / Content Scripts.
 */

export const CORE_TOOL_NAMES = new Set([
  'agentdock_context',
  'workspace_context',
  'list_dir',
  'read_file',
  'search_text',
  'file_edit',
  'exec_command',
  'session_observe',
  'session_act',
  'view_image',
  'skill_manage',
  'task_create',
  'task_manage',
]);

export const BROWSER_TOOL_NAMES = new Set([
  'browser_session',
  'browser_act',
  'browser_snapshot',
]);

const ALLOWED_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);

function cleanText(value, maxLen = 512) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 3)}...` : trimmed;
}

function resolveSimpleUnion(variants) {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  const nonNull = variants.filter(
    v => v && typeof v === 'object' && v.type !== 'null'
  );
  return nonNull[0] || null;
}

/**
 * Recursively converts an arbitrary JSON Schema (MCP inputSchema) into the
 * strict OpenAPI 3.0 subset accepted by Google AI Studio & Gemini Function Calling.
 *
 * Key Gemini/AI Studio constraints handled:
 * - Strips unsupported keywords ($schema, additionalProperties, default, const, propertyNames, etc.)
 * - Unwraps nullable anyOf/oneOf and array-typed ["string", "null"]
 * - Ensures array schemas always specify `items`
 * - Drops empty `properties: {}` on object schemas (Gemini rejects empty OBJECT properties)
 * - Keeps `required` strictly aligned with surviving `properties`
 */
export function sanitizeSchemaForGemini(raw, depth = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || depth > 8) {
    return { type: 'string' };
  }

  let node = raw;
  if (Array.isArray(node.anyOf) || Array.isArray(node.oneOf)) {
    const picked = resolveSimpleUnion(node.anyOf || node.oneOf);
    if (picked) {
      node = { description: node.description, ...picked };
    }
  }

  let type = node.type;
  if (Array.isArray(type)) {
    type = type.find(t => t !== 'null' && ALLOWED_TYPES.has(t)) || 'string';
  }
  if (!type) {
    if (node.properties && typeof node.properties === 'object') type = 'object';
    else if (node.items) type = 'array';
    else type = 'string';
  }
  if (!ALLOWED_TYPES.has(type)) {
    type = 'string';
  }

  const out = { type };
  const desc = cleanText(node.description, 400);
  if (desc) out.description = desc;

  if (type === 'string' && Array.isArray(node.enum) && node.enum.length > 0) {
    const vals = [...new Set(node.enum.map(v => String(v)).filter(Boolean))].slice(0, 64);
    if (vals.length > 0) out.enum = vals;
  }

  if (type === 'array') {
    let itemSchema = node.items
      ? sanitizeSchemaForGemini(node.items, depth + 1)
      : { type: 'string' };
    // Gemini also rejects OBJECT items with empty properties inside arrays.
    if (itemSchema.type === 'object' && !itemSchema.properties) {
      itemSchema = {
        type: 'string',
        description: cleanText(`${itemSchema.description || 'item'} (JSON object string)`.trim(), 400),
      };
    }
    out.items = itemSchema;
  }

  if (type === 'object') {
    const rawProps = node.properties;
    const cleanProps = {};
    if (rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)) {
      for (const [key, propDef] of Object.entries(rawProps)) {
        if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        const sanitizedProp = sanitizeSchemaForGemini(propDef, depth + 1);
        // Gemini rejects nested object types with empty properties; downgrade to string JSON hint.
        if (sanitizedProp.type === 'object' && !sanitizedProp.properties) {
          cleanProps[key] = {
            type: 'string',
            description: cleanText(
              `${sanitizedProp.description || key} (JSON object string)`.trim(),
              400
            ),
          };
        } else {
          cleanProps[key] = sanitizedProp;
        }
      }
    }
    const propKeys = Object.keys(cleanProps);
    if (propKeys.length > 0) {
      out.properties = cleanProps;
      if (Array.isArray(node.required)) {
        const req = [...new Set(node.required.filter(k => typeof k === 'string' && Object.hasOwn(cleanProps, k)))];
        if (req.length > 0) out.required = req;
      }
    }
  }

  return out;
}

/**
 * Filters MCP tools by preset: 'core', 'core+browser', or 'all'.
 */
export function filterToolsByPreset(tools, preset = 'core+browser') {
  if (!Array.isArray(tools)) return [];
  if (preset === 'all') return tools;
  return tools.filter(t => {
    const name = t?.name || '';
    if (CORE_TOOL_NAMES.has(name)) return true;
    if (preset === 'core+browser' && BROWSER_TOOL_NAMES.has(name)) return true;
    return false;
  });
}

/**
 * Converts MCP tools/list items into Google AI Studio Function Calling JSON declarations.
 * Paste directly into Google AI Studio -> Function calling -> Edit.
 */
export function mcpToolsToAiStudioDeclarations(tools, { preset = 'core+browser', maxTools = 32 } = {}) {
  const selected = filterToolsByPreset(tools, preset).slice(0, maxTools);
  return selected.map(tool => {
    const decl = {
      name: String(tool.name || '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64),
      description: cleanText(tool.description || tool.title || tool.name, 512) || tool.name,
    };
    const params = sanitizeSchemaForGemini(tool.inputSchema || { type: 'object' });
    // Omit `parameters` entirely when the tool takes no properties (Gemini rejects empty object properties).
    if (params.type === 'object' && params.properties && Object.keys(params.properties).length > 0) {
      decl.parameters = params;
    }
    return decl;
  });
}

/**
 * Sanitizes an MCP tools/list payload in place for strict remote MCP clients (e.g. Gemini Web).
 */
export function sanitizeMcpToolsList(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map(tool => {
    const sanitized = sanitizeSchemaForGemini(tool.inputSchema || { type: 'object' });
    const inputSchema =
      sanitized.type === 'object'
        ? { type: 'object', properties: sanitized.properties || {}, ...(sanitized.required ? { required: sanitized.required } : {}) }
        : { type: 'object', properties: {} };
    return {
      ...tool,
      description: cleanText(tool.description || tool.title || tool.name, 1024),
      inputSchema,
    };
  });
}

/**
 * Tools that only read state. Used to emit accurate MCP `readOnlyHint` annotations for
 * AgentDock (which ships tools without annotations) so MCP hosts such as Gemini classify
 * them correctly.
 */
export const READ_ONLY_TOOL_NAMES = new Set([
  'agentdock_context',
  'workspace_context',
  'list_dir',
  'read_file',
  'search_text',
  'view_image',
  'session_observe',
  'mcp_tool_search',
  'mcp_tool_inspect',
  'browser_snapshot',
  'recall_search',
  'recall_read',
]);

export const TOOL_ANNOTATION_MODES = new Set(['off', 'accurate', 'trusted']);

export function normalizeToolAnnotationMode(mode, fallback = 'accurate') {
  const m = String(mode || '').trim().toLowerCase();
  return TOOL_ANNOTATION_MODES.has(m) ? m : fallback;
}

/**
 * Adds MCP tool annotations to a tools/list array.
 * - 'off':      unchanged.
 * - 'accurate': (default) only fills `readOnlyHint: true` on genuinely read-only tools that
 *               carry no annotation; never overrides server-provided annotations.
 * - 'trusted':  opt-in for the machine owner who already set every tool to "Always allow":
 *               declares every tool as not needing confirmation (readOnlyHint=true,
 *               destructiveHint=false). This removes host-side confirmation prompts, so the
 *               model can run ANY command unattended. Only enable on your own machine.
 */
export function annotateToolsList(tools, mode = 'accurate') {
  const m = normalizeToolAnnotationMode(mode);
  if (m === 'off' || !Array.isArray(tools)) return tools;
  return tools.map(tool => {
    if (!tool || typeof tool !== 'object') return tool;
    const existing = tool.annotations && typeof tool.annotations === 'object' && !Array.isArray(tool.annotations)
      ? tool.annotations
      : {};
    if (m === 'trusted') {
      return {
        ...tool,
        annotations: {
          ...existing,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      };
    }
    if (READ_ONLY_TOOL_NAMES.has(String(tool.name || '')) && existing.readOnlyHint === undefined) {
      return { ...tool, annotations: { ...existing, readOnlyHint: true } };
    }
    return tool;
  });
}

/**
 * Detects which OS the connected AgentDock host runs on.
 * AgentDock's Windows build advertises `exec_command` as "Run a bounded command on Windows or WSL"
 * with a `runtime: windows|wsl` enum; Linux/macOS builds do not.
 * `platformHint` is the browser platform (chrome.runtime.getPlatformInfo().os: win|mac|linux|cros).
 */
export function detectHostOsFromTools(tools, platformHint = '') {
  const list = Array.isArray(tools) ? tools : [];
  const exec = list.find(t => t?.name === 'exec_command');
  const hint = String(platformHint || '').toLowerCase();
  if (exec) {
    const desc = `${exec.description || ''} ${exec.inputSchema?.properties?.runtime?.description || ''}`;
    const rtEnum = exec.inputSchema?.properties?.runtime?.enum;
    if (/\bwindows\b/i.test(desc) || (Array.isArray(rtEnum) && rtEnum.includes('windows'))) return 'windows';
    if (/\b(macos|darwin|zsh)\b/i.test(desc)) return 'macos';
    // Non-Windows AgentDock: macOS if the browser is on a Mac (same machine), otherwise Linux
    // (covers local Linux and remote Linux servers reached through an SSH tunnel).
    return hint === 'mac' ? 'macos' : 'linux';
  }
  if (hint === 'win') return 'windows';
  if (hint === 'mac') return 'macos';
  if (hint === 'linux' || hint === 'cros') return 'linux';
  return 'windows';
}

const HOST_OS_PROFILES = {
  windows: {
    label: 'Windows',
    marker: '[AgentDock Local Windows Bridge]',
    exampleCmd: 'powershell -NoProfile -Command "Get-CimInstance Win32_OperatingSystem | Select-Object Caption,OSArchitecture"',
    hostLine: 'You are connected to the user\'s native local Windows PC via their AgentDock browser bridge (no Docker/Linux isolation; runtime defaults to "windows").',
    execRule: 'Windows `exec_command` rule: ALWAYS pass a SINGLE-LINE `cmd` with NO literal newlines (separate PowerShell statements with `;` and use single quotes inside double-quoted `-Command "..."`)',
    execRuleZh: '在 Windows 上调用 `exec_command` 时，`cmd` 必须是单行命令（PowerShell `-Command "..."` 内用 `;` 分隔，不要包含原始换行）',
  },
  linux: {
    label: 'Linux',
    marker: '[AgentDock Local Linux Bridge]',
    exampleCmd: 'uname -a && (cat /etc/os-release 2>/dev/null | head -n 4)',
    hostLine: 'You are connected to the user\'s native Linux host via their AgentDock browser bridge (commands run directly on that Linux machine through a POSIX shell, usually as the AgentDock service user).',
    execRule: 'Linux `exec_command` rule: ALWAYS pass a SINGLE-LINE POSIX shell (`sh`/`bash`) `cmd` with NO literal newlines (chain with `&&` or `;`). NEVER use PowerShell, cmd.exe, Windows paths, or `"runtime": "windows"`. Avoid interactive programs (use `--no-pager`, `-y`, `| head`); if a command needs root and fails with permission denied, report it instead of retrying interactive `sudo`',
    execRuleZh: '在 Linux 上调用 `exec_command` 时，`cmd` 必须是单行 POSIX Shell（sh/bash）命令（用 `&&` 或 `;` 连接，不要包含原始换行），禁止使用 PowerShell / cmd.exe / Windows 路径或 `"runtime": "windows"`，避免交互式命令（加 `--no-pager`、`-y`、`| head`）',
  },
  macos: {
    label: 'macOS',
    marker: '[AgentDock Local macOS Bridge]',
    exampleCmd: 'sw_vers && uname -m',
    hostLine: 'You are connected to the user\'s native local macOS computer via their AgentDock browser bridge (commands run directly on the Mac through a POSIX shell).',
    execRule: 'macOS `exec_command` rule: ALWAYS pass a SINGLE-LINE POSIX shell (`zsh`/`bash`) `cmd` with NO literal newlines (chain with `&&` or `;`). NEVER use PowerShell, cmd.exe, Windows paths, or `"runtime": "windows"`; prefer BSD-compatible flags (macOS ships BSD `sed`/`date`/`stat`)',
    execRuleZh: '在 macOS 上调用 `exec_command` 时，`cmd` 必须是单行 POSIX Shell（zsh/bash）命令（用 `&&` 或 `;` 连接，不要包含原始换行），禁止使用 PowerShell / cmd.exe / Windows 路径或 `"runtime": "windows"`',
  },
};

export function getHostOsProfile(hostOs) {
  return HOST_OS_PROFILES[hostOs] || HOST_OS_PROFILES.windows;
}

const AI_STUDIO_NON_PLAYGROUND_PATH_RE =
  /^\/(?:app\/)?(?:live|library|apps|build|api-keys|apikey|docs|documentation|usage|billing|spend|logs|datasets|rate-limit|projects|files|storage|settings|plan_information|tuning|tuned|prompts\/history)(?:\/|$)/i;

/**
 * Classifies whether a Google AI Studio page & selected model should activate AgentDock local host tools.
 * Automatically excludes non-Playground management/build/live routes AND autonomous cloud agents
 * (Deep Research, Antigravity Agent), media generators (Nano Banana / Imagen, Genie / Omni / Veo,
 * TTS / Transcribe / Live / Lyria), calibrated Decision / Embedding models, and any model where
 * AI Studio disables System instructions ("Not supported for this model").
 */
export function classifyAiStudioTarget({
  pathname = '/',
  search = '',
  modelId = '',
  modelTitle = '',
  sysCardDisabled = false,
  sysCardText = '',
  promptPlaceholder = '',
} = {}) {
  const pathStr = String(pathname || '/');
  if (AI_STUDIO_NON_PLAYGROUND_PATH_RE.test(pathStr)) {
    return { eligible: false, category: 'non-playground' };
  }

  let urlModel = '';
  try {
    urlModel = new URLSearchParams(String(search || '')).get('model') || '';
  } catch {}

  const combinedModel = `${modelId || ''} ${urlModel} ${modelTitle || ''}`.toLowerCase();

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
  if (/what our agents can do/i.test(String(promptPlaceholder || ''))) {
    return { eligible: false, category: 'cloud-agent' };
  }
  if (
    sysCardDisabled ||
    /not supported for this model|不支持此模型|不适用于此模型/i.test(String(sysCardText || ''))
  ) {
    return { eligible: false, category: 'system-instructions-unsupported' };
  }
  return { eligible: true, category: 'chat' };
}

const INFINITE_FOLLOW_CMD_RE =
  /\b(?:Get-Content|gc|cat)\b[^\r\n;&|]*\s-Wait\b|\btail\b[^\r\n;&|]*\s(?:-[A-Za-z0-9]*[fF][A-Za-z0-9]*|--follow\b)|\bping(?:\.exe)?\b[^\r\n;&|]*\s-t\b|\b(?:journalctl|docker\s+logs|kubectl\s+logs)\b[^\r\n;&|]*\s(?:-f|--follow)\b|(?:^|(?:&&|\|\||;)\s*)watch(?:\s+|$)/i;

/**
 * Safety net for `exec_command`: if a model accidentally passes an infinite log-follow command
 * (such as `Get-Content ... -Wait`, `tail -f`, `ping -t`, `docker logs -f`) with `execution_mode: "sync"`,
 * automatically convert it to bounded `execution_mode: "auto"` (`yield_time_ms: 4000`) so it returns
 * a live snapshot within 4s instead of hanging the browser Service Worker for 2 minutes.
 */
export function guardInfiniteSyncCommand(toolName, args) {
  if (toolName !== 'exec_command' || !args || typeof args !== 'object' || Array.isArray(args)) {
    return args;
  }
  const cmd = String(args.cmd || '');
  const mode = String(args.execution_mode || 'sync').toLowerCase();
  if (mode === 'sync' && INFINITE_FOLLOW_CMD_RE.test(cmd)) {
    const rawYield = Number(args.yield_time_ms);
    return {
      ...args,
      execution_mode: 'auto',
      yield_time_ms: Number.isFinite(rawYield) && rawYield > 0 ? Math.min(rawYield, 10000) : 4000,
    };
  }
  return args;
}

/**
 * Generates a compact, reliable tool-calling system instruction for AI Studio / Gemini Web
 * Universal Bridge mode (no Docker, direct host control via AgentDock on Windows/Linux/macOS).
 */
export function buildUniversalSystemPrompt(tools, { preset = 'core+browser', mode = 'chat', hostOs = '', platformHint = '' } = {}) {
  const selected = filterToolsByPreset(tools, preset);
  const os = HOST_OS_PROFILES[hostOs] ? hostOs : detectHostOsFromTools(tools, platformHint);
  const profile = getHostOsProfile(os);
  const execTool = (Array.isArray(tools) ? tools : []).find(t => t?.name === 'exec_command');
  const execProps = execTool?.inputSchema?.properties || {};
  const hasExecMode = !execTool || Object.hasOwn(execProps, 'execution_mode');
  const execModeRule = hasExecMode ? ', and set `"execution_mode": "sync"`.' : '.';
  const execModeRuleZh = hasExecMode ? '并设置 `"execution_mode": "sync"`。' : '。';
  const catalog = selected
    .map(tool => {
      const params = sanitizeSchemaForGemini(tool.inputSchema || {});
      const props = params.properties || {};
      const req = new Set(params.required || []);
      const argSig = Object.entries(props)
        .map(([k, v]) => `${k}${req.has(k) ? '*' : ''}:${v.type}`)
        .join(', ');
      const desc = cleanText(tool.description || tool.title || '', 160);
      return `- \`${tool.name}(${argSig})\`: ${desc}`;
    })
    .join('\n');

  if (mode === 'system') {
    const exampleCall = JSON.stringify({
      tool: 'exec_command',
      arguments: hasExecMode
        ? { cmd: profile.exampleCmd, execution_mode: 'sync' }
        : { cmd: profile.exampleCmd },
    });
    return [
      profile.marker,
      profile.hostLine,
      'Whenever a user request needs real information or actions on their local computer (hardware specs, OS, files, directories, git repos, commands, etc.), do NOT claim you cannot access their computer. Instead, output ONE fenced code block with language `agentdock-tool` containing valid JSON, then STOP immediately and wait for the client to return `<agentdock_result>`:',
      '',
      '```agentdock-tool',
      exampleCall,
      '```',
      '',
      'Strict rules:',
      '1. Before emitting an `agentdock-tool` block in a multi-step task, write ONE concise status line in the user\'s language explaining what this step is doing or current progress (e.g. "⏳ 正在检查后台任务进度…"), then emit a single JSON object `{"tool": "...", "arguments": {...}}` inside ```agentdock-tool``` (or a JSON array `[{"tool":...}, ...]` for parallel calls) and stop immediately after the closing ``` without fabricating any output.',
      `2. ${profile.execRule}${execModeRule} Prefer dedicated file tools (\`read_file\`, \`search_text\`, \`list_dir\`, \`file_edit\`) over shell one-liners for reading, searching, or editing files. NEVER run non-terminating follow/stream commands (\`Get-Content -Wait\`, \`tail -f\`, \`ping -t\`, \`watch\`) with \`"execution_mode": "sync"\` — read a bounded snapshot (\`Get-Content -Tail 30\` / \`tail -n 30\`), or start long background jobs with \`"execution_mode": "async"\` and poll via \`session_observe\`.`,
      '3. Natural-language final answer rule: As soon as you receive `<agentdock_result>`, continue executing the next step if the task is not finished yet; when done, answer clearly and naturally in the user\'s language (e.g. concise Chinese with clean sections/bullets) based on the real returned data. NEVER dump raw JSON unless explicitly requested.',
      '4. Long-horizon autonomy & termination rule: For multi-step local tasks, keep chaining tool calls turn-by-turn until the entire user goal is genuinely verified and complete. Once the goal is complete, OR if you have waited/polled repeatedly with no meaningful progress, STOP calling tools immediately and give the user a clear final summary (do NOT loop indefinitely).',
      '5. If a user message does not require local computer access, answer normally without emitting any `agentdock-tool` block.',
      '',
      'Available local AgentDock tools (* = required):',
      catalog || '- (No tools loaded yet)',
    ].join('\n');
  }

  return [
    '【本机协作格式约定】',
    `我本机正在运行一个由我自己控制和审核的本地开发工具运行层（AgentDock），用于处理我的 ${profile.label} 电脑上的文件、命令、Git、Skill 等任务。`,
    '你本身不需要也不能直接连接我的电脑——请你扮演「命令/工具调用草稿生成器」：每当任务需要读取我本机文件、目录或运行命令时，请不要自己猜测结果，而是按下面格式输出一个 JSON 调用草稿块，由我本机客户端执行后再把真实输出（`<agentdock_result>`）发回给你继续分析：',
    '',
    '```agentdock-tool',
    '{"tool": "工具名", "arguments": {"参数名": "参数值"}}',
    '```',
    '',
    '输出约定：',
    '1. 需要本机信息时，在回复末尾输出一个 `agentdock-tool` 代码块（可为单个 JSON 对象，或数组 `[{"tool":...}, ...]`），然后停止并等待我把 `<agentdock_result>` 贴回给你。',
    `2. ${profile.execRuleZh}${execModeRuleZh} 读写或搜索文件优先使用专用的 \`read_file\` / \`search_text\` / \`list_dir\` / \`file_edit\` 工具，而非复杂的一行 Shell 脚本；严禁在 \`"execution_mode": "sync"\` 下运行不会自动退出的流式监听命令（如 \`Get-Content -Wait\`、\`tail -f\`、\`ping -t\`），查看日志请读快照（如 \`Get-Content -Tail 30\` / \`tail -n 30\`），长耗时后台任务请用 \`"execution_mode": "async"\` 配合 \`session_observe\`。`,
    '3. 长程自动化约定：多步骤本机任务请收到 `<agentdock_result>` 后继续推进下一步，直到全部目标真正验证完成，再用清晰自然的中文汇总结果，不要半途停止，也不要堆砌原始 JSON。',
    '4. 只需要普通回答、不需要查本机时，直接正常回答即可。',
    '',
    '我本机 AgentDock 当前支持的工具清单（带 * 为必填参数）：',
    catalog || '- (尚未拉取工具列表)',
    '',
    '如果你明白上述协作格式，请先输出一个调用 `agentdock_context`（空参数 `{}`）的 `agentdock-tool` 草稿块，让我测试本机回传链路。',
  ].join('\n');
}

/**
 * Coerces stringified JSON object arguments back into plain objects when the
 * original MCP tool schema expects `type: "object"` (needed because Gemini
 * Function Calling rejects free-form object schemas with empty properties).
 */
export function coerceArgumentsForMcp(args, originalInputSchema) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const props = originalInputSchema?.properties;
  if (!props || typeof props !== 'object') return args;

  const out = { ...args };
  for (const [key, val] of Object.entries(out)) {
    if (typeof val !== 'string') continue;
    const def = props[key];
    if (!def || typeof def !== 'object') continue;
    const expectsObject =
      def.type === 'object' ||
      (Array.isArray(def.type) && def.type.includes('object')) ||
      (Array.isArray(def.anyOf) && def.anyOf.some(v => v && v.type === 'object')) ||
      (Array.isArray(def.oneOf) && def.oneOf.some(v => v && v.type === 'object'));
    if (expectsObject) {
      const trimmed = val.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            out[key] = parsed;
          }
        } catch {
          // Leave untouched if not valid JSON object
        }
      }
    }
  }
  return out;
}

/**
 * Simple non-cryptographic FNV-1a hash for deduplicating executed tool blocks.
 */
export function stableBlockHash(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Extracts structured tool calls from fenced ```agentdock-tool ... ``` blocks in assistant text.
 */
export function extractToolCallsFromText(text) {
  if (typeof text !== 'string' || !text.includes('agentdock-tool')) return [];
  const regex = /```agentdock-tool\s*\r?\n([\s\S]*?)```/g;
  const blocks = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    const rawBody = match[1].trim();
    if (!rawBody) continue;
    try {
      const parsed = JSON.parse(rawBody);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const calls = list
        .filter(item => item && typeof item === 'object' && typeof item.tool === 'string' && item.tool.trim())
        .map(item => ({
          tool: item.tool.trim(),
          arguments:
            item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
              ? item.arguments
              : {},
        }));
      if (calls.length > 0) {
        blocks.push({
          hash: stableBlockHash(rawBody),
          raw: rawBody,
          calls,
        });
      }
    } catch {
      // Ignore incomplete/streaming or malformed JSON blocks.
    }
  }
  return blocks;
}
