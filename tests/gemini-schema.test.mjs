import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeSchemaForGemini,
  mcpToolsToAiStudioDeclarations,
  sanitizeMcpToolsList,
  annotateToolsList,
  detectHostOsFromTools,
  classifyAiStudioTarget,
  guardInfiniteSyncCommand,
  buildUniversalSystemPrompt,
  coerceArgumentsForMcp,
  extractToolCallsFromText,
} from '../extension/lib/gemini-schema.mjs';

test('sanitizeSchemaForGemini strips unsupported keywords and empty nested objects', () => {
  const input = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      path: { type: ['string', 'null'], description: 'Target file path', default: '.' },
      tags: { type: 'array', description: 'Filter tags' },
      records: { type: 'array', items: { type: 'object', properties: {} }, description: 'Arbitrary records' },
      mode: { anyOf: [{ type: 'string', enum: ['read', 'write'] }, { type: 'null' }] },
      meta: { type: 'object', properties: {}, description: 'Arbitrary metadata' },
    },
    required: ['path', 'nonexistent_key'],
  };

  const out = sanitizeSchemaForGemini(input);
  assert.equal(out.type, 'object');
  assert.equal('$schema' in out, false);
  assert.equal('additionalProperties' in out, false);
  assert.equal(out.properties.path.type, 'string');
  assert.equal('default' in out.properties.path, false);
  assert.deepEqual(out.properties.tags.items, { type: 'string' });
  assert.equal(out.properties.records.items.type, 'string');
  assert.deepEqual(out.properties.mode.enum, ['read', 'write']);
  // Empty nested object downgraded to string hint for Gemini compatibility
  assert.equal(out.properties.meta.type, 'string');
  assert.deepEqual(out.required, ['path']);
});

test('mcpToolsToAiStudioDeclarations omits parameters for zero-arg tools', () => {
  const tools = [
    {
      name: 'agentdock_context',
      description: 'Return current host environment context.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'exec_command',
      description: 'Execute a shell command.',
      inputSchema: {
        type: 'object',
        properties: { command: { type: 'string', description: 'Shell command' } },
        required: ['command'],
      },
    },
    {
      name: 'recall_maintain',
      description: 'Memory maintenance.',
      inputSchema: { type: 'object', properties: {} },
    },
  ];

  const decls = mcpToolsToAiStudioDeclarations(tools, { preset: 'core' });
  assert.equal(decls.length, 2);
  assert.equal(decls[0].name, 'agentdock_context');
  assert.equal('parameters' in decls[0], false);
  assert.equal(decls[1].name, 'exec_command');
  assert.equal(decls[1].parameters.type, 'object');
  assert.deepEqual(decls[1].parameters.required, ['command']);
});

test('sanitizeMcpToolsList preserves valid MCP structure while cleaning schemas', () => {
  const tools = [
    {
      name: 'read_file',
      description: 'Read UTF-8 text slice.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  ];
  const out = sanitizeMcpToolsList(tools);
  assert.equal(out.length, 1);
  assert.equal('additionalProperties' in out[0].inputSchema, false);
  assert.equal(out[0].inputSchema.properties.path.type, 'string');
});

test('extractToolCallsFromText parses single and array agentdock-tool blocks', () => {
  const reply = [
    '我来检查一下你的目录：',
    '```agentdock-tool',
    '{"tool": "list_dir", "arguments": {"path": "C:\\\\Users\\\\demo"}}',
    '```',
    '再来一次批量：',
    '```agentdock-tool',
    '[{"tool": "agentdock_context", "arguments": {}}, {"tool": "exec_command", "arguments": {"command": "git status"}}]',
    '```',
  ].join('\n');

  const blocks = extractToolCallsFromText(reply);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].calls[0].tool, 'list_dir');
  assert.equal(blocks[1].calls.length, 2);
  assert.equal(blocks[1].calls[1].arguments.command, 'git status');
});

test('buildUniversalSystemPrompt renders concise tool signatures', () => {
  const prompt = buildUniversalSystemPrompt(
    [
      {
        name: 'exec_command',
        description: 'Run command on Windows host',
        inputSchema: {
          type: 'object',
          properties: { command: { type: 'string' }, cwd: { type: 'string' } },
          required: ['command'],
        },
      },
    ],
    { preset: 'core' }
  );
  assert.match(prompt, /exec_command\(command\*:string, cwd:string\)/);
  assert.match(prompt, /```agentdock-tool/);
});

test('buildUniversalSystemPrompt mode="system" emits valid JSON example and Windows single-line / human-answer rules', () => {
  const prompt = buildUniversalSystemPrompt(
    [
      {
        name: 'exec_command',
        description: 'Run command on Windows host',
        inputSchema: {
          type: 'object',
          properties: { cmd: { type: 'string' }, execution_mode: { type: 'string' } },
          required: ['cmd'],
        },
      },
    ],
    { preset: 'core', mode: 'system' }
  );
  assert.match(prompt, /^\[AgentDock Local Windows Bridge\]/);
  assert.match(prompt, /SINGLE-LINE `cmd`/);
  assert.match(prompt, /"execution_mode": "sync"/);
  assert.match(prompt, /Natural-language final answer/i);
  assert.ok(!prompt.includes('如果你明白上述协作格式'), 'system mode must not include unsolicited chat test prompt');

  // Verify the example inside ```agentdock-tool``` is strictly valid JSON parseable by extractToolCallsFromText
  const blocks = extractToolCallsFromText(prompt);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].calls[0].tool, 'exec_command');
  assert.equal(blocks[0].calls[0].arguments.execution_mode, 'sync');
  assert.match(blocks[0].calls[0].arguments.cmd, /powershell -NoProfile -Command "/);
});

test('coerceArgumentsForMcp parses stringified JSON objects for object-typed and anyOf/oneOf MCP properties', () => {
  const schema = {
    type: 'object',
    properties: {
      cmd: { type: 'string' },
      env: { type: 'object', additionalProperties: { type: 'string' } },
      meta: { anyOf: [{ type: 'object' }, { type: 'null' }] },
      opts: { oneOf: [{ type: 'object' }, { type: 'null' }] },
    },
  };
  const out = coerceArgumentsForMcp(
    { cmd: 'echo hi', env: '{"FOO":"bar"}', meta: '{"k":1}', opts: '{"fast":true}' },
    schema
  );
  assert.equal(out.cmd, 'echo hi');
  assert.deepEqual(out.env, { FOO: 'bar' });
  assert.deepEqual(out.meta, { k: 1 });
  assert.deepEqual(out.opts, { fast: true });
});

test('detectHostOsFromTools & buildUniversalSystemPrompt adapt to Linux and macOS AgentDock schemas without PowerShell', () => {
  // Real Linux AgentDock v1.2.0 exec_command schema (no Windows description, no runtime: windows enum)
  const linuxTools = [
    {
      name: 'exec_command',
      description: 'Run a bounded command. Bind an exact Skill with skill_ref to use its resolved root.',
      inputSchema: {
        type: 'object',
        properties: { cmd: { type: 'string' }, execution_mode: { type: 'string' } },
        required: ['cmd'],
      },
    },
  ];
  assert.equal(detectHostOsFromTools(linuxTools, 'linux'), 'linux');
  // Even when a Windows user connects to a remote Linux AgentDock via SSH tunnel (-L 8765:127.0.0.1:8765), detect Linux!
  assert.equal(detectHostOsFromTools(linuxTools, 'win'), 'linux');
  // Local macOS browser connected to non-Windows AgentDock -> macOS
  assert.equal(detectHostOsFromTools(linuxTools, 'mac'), 'macos');

  const linuxSys = buildUniversalSystemPrompt(linuxTools, { preset: 'core', mode: 'system', platformHint: 'linux' });
  assert.match(linuxSys, /^\[AgentDock Local Linux Bridge\]/);
  assert.match(linuxSys, /POSIX shell/i);
  assert.ok(!/powershell -NoProfile/i.test(linuxSys), 'Linux system prompt must not suggest PowerShell');
  const blocks = extractToolCallsFromText(linuxSys);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0].calls[0].arguments.cmd, /uname -a/);

  const macSys = buildUniversalSystemPrompt(linuxTools, { preset: 'core', mode: 'system', platformHint: 'mac' });
  assert.match(macSys, /^\[AgentDock Local macOS Bridge\]/);
  assert.match(macSys, /sw_vers/);

  // Explicit hostOs override lets a macOS browser SSH-tunneled to a Linux VPS force Linux POSIX instructions
  const macToLinux = buildUniversalSystemPrompt(linuxTools, {
    preset: 'core',
    mode: 'system',
    platformHint: 'mac',
    hostOs: 'linux',
  });
  assert.match(macToLinux, /^\[AgentDock Local Linux Bridge\]/);
  assert.match(macToLinux, /read_file/);
});

test('annotateToolsList supports trusted, accurate, and off modes including v1.3.0 recall read-only tools', () => {
  const rawTools = [
    { name: 'read_file', annotations: { readOnlyHint: true, destructiveHint: false } },
    { name: 'exec_command', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } },
    { name: 'list_dir' },
    { name: 'recall_search' },
    { name: 'recall_read' },
    { name: 'workflow_template_manage' },
  ];

  const off = annotateToolsList(rawTools, 'off');
  assert.equal(off[1].annotations.destructiveHint, true);

  const accurate = annotateToolsList(rawTools, 'accurate');
  assert.equal(accurate[1].annotations.destructiveHint, true);
  assert.equal(accurate[2].annotations.readOnlyHint, true);
  assert.equal(accurate[3].annotations.readOnlyHint, true);
  assert.equal(accurate[4].annotations.readOnlyHint, true);
  assert.equal(accurate[5].annotations, undefined, 'workflow_template_manage is mutable and must not be marked readOnly in accurate mode');

  const trusted = annotateToolsList(rawTools, 'trusted');
  for (const t of trusted) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.destructiveHint, false);
    assert.equal(t.annotations.idempotentHint, true);
    assert.equal(t.annotations.openWorldHint, false);
  }
});

test('AgentDock v1.3.0 flattened workflow_template_manage schema sanitizes cleanly for Gemini & AI Studio', () => {
  const v130WorkflowTool = {
    name: 'workflow_template_manage',
    description: 'List, get, get multiple, publish, delete, or match AgentDock workflow templates.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'get_many', 'publish', 'delete', 'match'] },
        template_id: { type: 'string' },
        template_ids: { type: 'array', items: { type: 'string' } },
        template: { type: 'object', properties: {} },
      },
      required: ['action'],
    },
  };
  const decls = mcpToolsToAiStudioDeclarations([v130WorkflowTool], { preset: 'all' });
  assert.equal(decls.length, 1);
  assert.deepEqual(decls[0].parameters.properties.action.enum, ['list', 'get', 'get_many', 'publish', 'delete', 'match']);
  assert.equal('retire' in decls[0].parameters.properties.action.enum, false);
  assert.equal(decls[0].parameters.properties.template.type, 'string');
  const sys = buildUniversalSystemPrompt([v130WorkflowTool], { preset: 'all', mode: 'system' });
  assert.match(sys, /workflow_template_manage\(action\*:string/);
});

test('classifyAiStudioTarget hides HUD on Deep Research, cloud agents, media/live models, and non-Playground routes', () => {
  // Normal chat Playground models stay eligible
  assert.deepEqual(
    classifyAiStudioTarget({
      pathname: '/prompts/new_chat',
      modelId: 'gemini-4-hydrogen-preview',
      modelTitle: 'Gemini 4 Hydrogen Preview',
      promptPlaceholder: 'Start typing a prompt to see what our models can do',
    }),
    { eligible: true, category: 'chat' }
  );
  assert.deepEqual(
    classifyAiStudioTarget({
      pathname: '/app/prompts/1abcDEF',
      modelId: 'gemini-4-neon',
      modelTitle: 'Gemini 4 Neon',
    }),
    { eligible: true, category: 'chat' }
  );

  // Deep Research (model ID, URL query, disabled System instructions, or agents placeholder) -> excluded
  assert.equal(
    classifyAiStudioTarget({
      pathname: '/prompts/1xyz',
      modelId: 'deep-research-max-preview-04-2026',
      modelTitle: 'Deep Research Max Preview (Apr-21-2026)',
      sysCardDisabled: true,
      sysCardText: 'System instructions Not supported for this model',
      promptPlaceholder: 'Start typing a prompt to see what our agents can do',
    }).eligible,
    false
  );
  assert.equal(
    classifyAiStudioTarget({
      pathname: '/prompts/new_chat',
      search: '?model=deep-research-preview-04-2026',
    }).category,
    'deep-research'
  );
  // Even when Run settings right drawer is collapsed, the Agents placeholder excludes Deep Research / Antigravity
  assert.equal(
    classifyAiStudioTarget({
      pathname: '/prompts/1xyz',
      promptPlaceholder: 'Start typing a prompt to see what our agents can do',
    }).category,
    'cloud-agent'
  );

  // Cloud agents, image/video/world, audio/music/live, decision/embedding -> excluded
  for (const [modelId, expectedCat] of [
    ['antigravity-preview-09-2026', 'cloud-agent'],
    ['nano-banana-2', 'image-gen'],
    ['gemini-2.5-flash-image-preview', 'image-gen'],
    ['imagen-4.0-generate-001', 'image-gen'],
    ['genie-4', 'video-world'],
    ['gemini-omni-1.2-flash', 'video-world'],
    ['veo-3.1-generate-preview', 'video-world'],
    ['gemini-2.5-flash-preview-tts', 'audio-music-live'],
    ['gemini-transcribe-live-1', 'audio-music-live'],
    ['gemini-live-1', 'audio-music-live'],
    ['lyria-3-pro', 'audio-music-live'],
    ['gemini-decision-1', 'specialized'],
    ['gemini-embedding-2', 'specialized'],
    ['robotics-er-1.5-streaming', 'specialized'],
  ]) {
    const res = classifyAiStudioTarget({ pathname: '/prompts/new_chat', modelId });
    assert.equal(res.eligible, false, `Expected ${modelId} to be excluded`);
    assert.equal(res.category, expectedCat, `Unexpected category for ${modelId}`);
  }

  // Model with disabled System instructions (e.g. legacy Gemma variant) -> excluded
  assert.equal(
    classifyAiStudioTarget({
      pathname: '/prompts/new_chat',
      modelId: 'gemma-3-27b-it',
      sysCardDisabled: true,
      sysCardText: 'Not supported for this model',
    }).category,
    'system-instructions-unsupported'
  );

  // Non-Playground AI Studio routes -> excluded
  for (const p of ['/live', '/app/live', '/library', '/apps', '/build', '/api-keys', '/docs', '/usage', '/billing', '/spend', '/logs', '/settings', '/tuning', '/prompts/history']) {
    const res = classifyAiStudioTarget({ pathname: p, modelId: 'gemini-4-hydrogen' });
    assert.equal(res.eligible, false, `Expected route ${p} to be excluded`);
    assert.equal(res.category, 'non-playground');
  }
});

test('guardInfiniteSyncCommand converts infinite log-follow commands in sync mode to bounded auto mode', () => {
  for (const cmd of [
    'Get-Content D:\\logs\\app.log -Tail 10 -Wait',
    'powershell -NoProfile -Command "Get-Content app.log -Wait"',
    'tail -f /var/log/syslog',
    'tail -n 50 -F /var/log/syslog',
    'ping -t 1.1.1.1',
    'docker logs -f my-container',
    'journalctl -u agentdock -f',
    'kubectl logs pod/web --follow',
    'watch -n 2 nvidia-smi',
  ]) {
    const guarded = guardInfiniteSyncCommand('exec_command', { cmd, execution_mode: 'sync' });
    assert.equal(guarded.execution_mode, 'auto', `Expected auto mode for: ${cmd}`);
    assert.equal(guarded.yield_time_ms, 4000);
    // Omitted execution_mode defaults to sync and is also guarded
    const guardedDefault = guardInfiniteSyncCommand('exec_command', { cmd });
    assert.equal(guardedDefault.execution_mode, 'auto');
  }

  // Safe bounded commands and async/auto modes stay untouched
  const safe1 = guardInfiniteSyncCommand('exec_command', {
    cmd: 'Get-Content D:\\logs\\app.log -Tail 20',
    execution_mode: 'sync',
  });
  assert.equal(safe1.execution_mode, 'sync');

  const safeAsync = guardInfiniteSyncCommand('exec_command', {
    cmd: 'tail -f /var/log/syslog',
    execution_mode: 'async',
  });
  assert.equal(safeAsync.execution_mode, 'async');

  const otherTool = guardInfiniteSyncCommand('read_file', { path: 'tail -f.txt' });
  assert.deepEqual(otherTool, { path: 'tail -f.txt' });
});
