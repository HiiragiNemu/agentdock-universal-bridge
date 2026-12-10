import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeSchemaForGemini,
  mcpToolsToAiStudioDeclarations,
  sanitizeMcpToolsList,
  annotateToolsList,
  detectHostOsFromTools,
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

test('annotateToolsList supports trusted, accurate, and off modes', () => {
  const rawTools = [
    { name: 'read_file', annotations: { readOnlyHint: true, destructiveHint: false } },
    { name: 'exec_command', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } },
    { name: 'list_dir' },
  ];

  const off = annotateToolsList(rawTools, 'off');
  assert.equal(off[1].annotations.destructiveHint, true);

  const accurate = annotateToolsList(rawTools, 'accurate');
  assert.equal(accurate[1].annotations.destructiveHint, true);
  assert.equal(accurate[2].annotations.readOnlyHint, true);

  const trusted = annotateToolsList(rawTools, 'trusted');
  for (const t of trusted) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.destructiveHint, false);
    assert.equal(t.annotations.idempotentHint, true);
    assert.equal(t.annotations.openWorldHint, false);
  }
});
