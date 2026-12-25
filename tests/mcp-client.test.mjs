import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  AgentDockMcpClient,
  formatMcpCallResult,
  parseMcpResponseBody,
} from '../extension/lib/mcp-client.mjs';

test('parseMcpResponseBody handles both JSON and SSE streams', () => {
  const jsonObj = parseMcpResponseBody('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 'application/json');
  assert.equal(jsonObj.result.ok, true);

  const sseText = 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"list_dir"}]}}\n\n';
  const sseObj = parseMcpResponseBody(sseText, 'text/event-stream');
  assert.equal(sseObj.result.tools[0].name, 'list_dir');
});

test('AgentDockMcpClient completes Streamable HTTP lifecycle and recovers expired sessions', async t => {
  let sessionCounter = 0;
  let activeSession = null;
  let forceExpireOnce = true;

  const server = http.createServer(async (req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '1.2.0' }));
      return;
    }
    if (req.url === '/mcp' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer test-secret') {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

      if (body.method === 'initialize') {
        activeSession = `sess-${++sessionCounter}`;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Mcp-Session-Id': activeSession,
        });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'mock-agentdock' } } })}\n\n`);
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSession });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'exec_command', description: 'Run cmd', inputSchema: { type: 'object', properties: { command: { type: 'string' } } } }] },
        }));
        return;
      }
      if (body.method === 'tools/call') {
        if (forceExpireOnce) {
          forceExpireOnce = false;
          res.writeHead(404);
          res.end('session expired');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSession });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: `ran: ${body.params.arguments.command}` }] },
        }));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const client = new AgentDockMcpClient({
    url: `http://127.0.0.1:${port}/mcp`,
    token: 'test-secret',
  });

  const health = await client.healthz();
  assert.equal(health.version, '1.2.0');

  const tools = await client.listTools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'exec_command');

  // First call triggers simulated 404 session expiry -> client auto-reinitializes and succeeds
  const callRes = await client.callTool('exec_command', { command: 'whoami' });
  assert.equal(formatMcpCallResult(callRes), 'ran: whoami');
  assert.equal(sessionCounter, 2);
});

test('AgentDockMcpClient does not bind `this` to client when calling fetch (Chrome WorkerGlobalScope safety)', async () => {
  const strictFetch = function (...args) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Failed to execute 'fetch' on 'WorkerGlobalScope': Illegal invocation");
    }
    return Promise.resolve(new Response(JSON.stringify({ ok: true, version: '1.2.0' }), { status: 200 }));
  };
  const client = new AgentDockMcpClient({ url: 'http://127.0.0.1:8765/mcp', fetchImpl: strictFetch });
  const h = await client.healthz();
  assert.equal(h.ok, true);
});

test('AgentDockMcpClient falls back from localhost to 127.0.0.1 when IPv6 localhost fails on Linux', async () => {
  const seenUrls = [];
  const linuxFetch = async url => {
    seenUrls.push(url);
    if (url.includes('://localhost:')) {
      throw new TypeError('fetch failed: connect ECONNREFUSED ::1:8765');
    }
    return new Response(JSON.stringify({ ok: true, version: '1.2.0' }), { status: 200 });
  };
  const client = new AgentDockMcpClient({ url: 'http://localhost:8765/mcp', fetchImpl: linuxFetch });
  const h = await client.healthz();
  assert.equal(h.ok, true);
  assert.deepEqual(seenUrls, ['http://localhost:8765/healthz', 'http://127.0.0.1:8765/healthz']);
  assert.equal(client.url, 'http://127.0.0.1:8765/mcp');
});

test('AgentDockMcpClient coalesces concurrent initialize() calls without clobbering sessionId', async t => {
  let initCalls = 0;
  let listCalls = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.method === 'initialize') {
      initCalls++;
      await new Promise(r => setTimeout(r, 40));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': `sess-${initCalls}` });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/list') {
      listCalls++;
      if (req.headers['mcp-session-id'] !== 'sess-1') {
        res.writeHead(400);
        res.end('stale session');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'read_file' }] } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const client = new AgentDockMcpClient({ url: `http://127.0.0.1:${port}/mcp`, token: 'tok' });
  const results = await Promise.all(Array.from({ length: 10 }, () => client.listTools()));
  assert.equal(initCalls, 1, '10 concurrent listTools() calls must coalesce to 1 initialize RPC');
  assert.equal(listCalls, 10);
  for (const r of results) assert.equal(r[0].name, 'read_file');
});
