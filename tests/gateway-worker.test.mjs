import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { UniversalGatewayDO } from '../gateway/worker.mjs';

function createMockSqlStorage() {
  const tables = { clients: new Map(), codes: new Map(), grants: new Map() };
  return {
    exec(sql, ...params) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('CREATE TABLE')) return [];
      if (q.startsWith('INSERT INTO clients')) {
        tables.clients.set(params[0], { client_id: params[0], client_name: params[1], redirect_uris: params[2], created_at: params[3] });
        return [];
      }
      if (q.startsWith('SELECT client_name, redirect_uris FROM clients')) {
        const row = tables.clients.get(params[0]);
        return row ? [row] : [];
      }
      if (q.startsWith('INSERT INTO codes')) {
        tables.codes.set(params[0], { code: params[0], client_id: params[1], redirect_uri: params[2], code_challenge: params[3], resource: params[4], expires_at: params[5] });
        return [];
      }
      if (q.startsWith('SELECT * FROM codes')) {
        const row = tables.codes.get(params[0]);
        return row ? [row] : [];
      }
      if (q.startsWith('DELETE FROM codes')) {
        tables.codes.delete(params[0]);
        return [];
      }
      if (q.startsWith('INSERT INTO grants')) {
        tables.grants.set(params[0], {
          grant_id: params[0], client_id: params[1], access_hash: params[2], access_expires_at: params[3], refresh_hash: params[4],
          prev_access_hash: null, prev_access_until: 0, prev_refresh_hash: null, prev_refresh_until: 0, prev_refresh_used: 0, revoked: 0,
        });
        return [];
      }
      if (q.includes('FROM grants WHERE revoked = 0 AND (refresh_hash = ? OR prev_refresh_hash = ?)')) {
        for (const g of tables.grants.values()) {
          if (g.revoked === 0 && (g.refresh_hash === params[0] || g.prev_refresh_hash === params[1])) return [g];
        }
        return [];
      }
      if (q.includes('SELECT grant_id, client_id, access_hash') || q.includes('SELECT grant_id, access_hash')) {
        const [h, now] = [params[0], params[1]];
        for (const g of tables.grants.values()) {
          if (g.revoked === 0 && ((g.access_hash === h && g.access_expires_at >= now) || (g.prev_access_hash === h && g.prev_access_until >= now))) {
            return [g];
          }
        }
        return [];
      }
      if (q.startsWith('UPDATE grants SET prev_access_hash')) {
        const g = tables.grants.get(params[8]);
        if (g) {
          g.prev_access_hash = params[0];
          g.prev_access_until = params[1];
          g.access_hash = params[2];
          g.access_expires_at = params[3];
          g.prev_refresh_hash = params[4];
          g.prev_refresh_until = params[5];
          g.prev_refresh_used = params[6];
          g.refresh_hash = params[7];
        }
        return [];
      }
      if (q.startsWith('UPDATE grants SET revoked = 1')) {
        const g = tables.grants.get(params[0]);
        if (g) g.revoked = 1;
        return [];
      }
      throw new Error(`Unhandled mock SQL: ${q}`);
    },
  };
}

test('UniversalGatewayDO supports Gemini CORS, long state, persistent refresh, and 60s previous-access grace', async () => {
  const sql = createMockSqlStorage();
  const state = {
    blockConcurrencyWhile: fn => fn(),
    storage: { sql },
  };
  const env = {
    PUBLIC_ORIGIN: 'https://example-gateway.workers.dev',
    OAUTH_PASSWORD: 'super-secret-owner-password',
    BRIDGE_TOKEN: 'bridge-secret-token-1234567890abcdef',
    PERSISTENT_REFRESH: 'true',
    GEMINI_SANITIZE_SCHEMAS: 'true',
  };
  const gateway = new UniversalGatewayDO(state, env);

  // 1. CORS OPTIONS for gemini.google.com
  const optRes = await gateway.fetch(new Request('https://example-gateway.workers.dev/mcp', {
    method: 'OPTIONS',
    headers: { Origin: 'https://gemini.google.com' },
  }));
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('Access-Control-Allow-Origin'), 'https://gemini.google.com');

  // 2. Both protected resource well-known endpoints return 200 and advertise AgentDock v1.3.0 canonical "mcp" scope
  const wk1 = await gateway.fetch(new Request('https://example-gateway.workers.dev/.well-known/oauth-protected-resource'));
  const wk2 = await gateway.fetch(new Request('https://example-gateway.workers.dev/.well-known/oauth-protected-resource/mcp'));
  const wkAs = await gateway.fetch(new Request('https://example-gateway.workers.dev/.well-known/oauth-authorization-server'));
  assert.equal(wk1.status, 200);
  assert.equal(wk2.status, 200);
  assert.equal(wkAs.status, 200);
  assert.deepEqual((await wk2.json()).scopes_supported, ['mcp']);
  assert.deepEqual((await wkAs.json()).scopes_supported, ['mcp']);

  // Unauthenticated /mcp returns v1.3.0 WWW-Authenticate challenge with realm="OAuth" & scope="mcp"
  const unauthMcp = await gateway.fetch(new Request('https://example-gateway.workers.dev/mcp', { method: 'POST', body: '{}' }));
  assert.equal(unauthMcp.status, 401);
  const wwwAuth = unauthMcp.headers.get('WWW-Authenticate') || '';
  assert.match(wwwAuth, /realm="OAuth"/);
  assert.match(wwwAuth, /scope="mcp"/);

  // 3. DCR with multiple Google redirect URIs
  const regRes = await gateway.fetch(new Request('https://example-gateway.workers.dev/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Gemini Web',
      redirect_uris: [
        'https://oauth-redirect.googleusercontent.com/r/app1',
        'https://oauth-redirect-sandbox.googleusercontent.com/r/app1',
        'https://oauth-redirect-test.googleusercontent.com/r/app1',
      ],
    }),
  }));
  assert.equal(regRes.status, 201);
  const regJson = await regRes.json();
  assert.ok(regJson.client_id);

  // 4. Authorize with 3000-char Gemini state + PKCE S256
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const longState = 'g'.repeat(3000);

  const authRes = await gateway.fetch(new Request('https://example-gateway.workers.dev/oauth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: regJson.client_id,
      redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/app1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: longState,
      password: env.OAUTH_PASSWORD,
    }),
  }));
  assert.equal(authRes.status, 302);
  const loc = new URL(authRes.headers.get('location'));
  assert.equal(loc.searchParams.get('state'), longState);
  const code = loc.searchParams.get('code');
  assert.ok(code);

  // 5. Exchange code for tokens
  const tokRes = await gateway.fetch(new Request('https://example-gateway.workers.dev/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: regJson.client_id,
      redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/app1',
      code,
      code_verifier: verifier,
    }),
  }));
  assert.equal(tokRes.status, 200);
  const tok1 = await tokRes.json();
  assert.ok(tok1.access_token);
  assert.ok(tok1.refresh_token);
  assert.equal(tok1.scope, 'mcp');

  // Invalid explicit scope on refresh is rejected with 400 invalid_scope without revoking the grant
  const badScopeRef = await gateway.fetch(new Request('https://example-gateway.workers.dev/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: regJson.client_id,
      refresh_token: tok1.refresh_token,
      scope: 'admin',
    }),
  }));
  assert.equal(badScopeRef.status, 400);
  assert.equal((await badScopeRef.json()).error, 'invalid_scope');

  // 6. Aggressive concurrent refresh (Gemini Web pattern) keeps persistent refresh token
  //    AND old access_token remains valid during 60s in-flight grace window!
  const refRes = await gateway.fetch(new Request('https://example-gateway.workers.dev/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: regJson.client_id,
      refresh_token: tok1.refresh_token,
      scope: '  mcp  ',
    }),
  }));
  assert.equal(refRes.status, 200);
  const tok2 = await refRes.json();
  assert.equal(tok2.refresh_token, tok1.refresh_token);
  assert.equal(tok2.scope, 'mcp');
  assert.notEqual(tok2.access_token, tok1.access_token);

  // Both new AND previous in-flight access token are accepted by _verifyBearer
  const oldOk = await gateway._verifyBearer(new Request('https://example-gateway.workers.dev/mcp', {
    headers: { Authorization: `Bearer ${tok1.access_token}` },
  }));
  const newAuth = await gateway._verifyBearerWithClient(new Request('https://example-gateway.workers.dev/mcp', {
    headers: { Authorization: `Bearer ${tok2.access_token}` },
  }));
  assert.equal(oldOk, true);
  assert.equal(newAuth.ok, true);
  assert.equal(newAuth.isGoogle, true);

  // 7. Google /mcp exec_command sync call is auto-bounded to 25s auto-yield while non-Google passes untouched
  let forwardedBody = null;
  gateway.bridgeWs = {
    readyState: 1,
    send(raw) {
      const msg = JSON.parse(raw);
      forwardedBody = JSON.parse(msg.body);
      const p = gateway.pending.get(msg.id);
      gateway.pending.delete(msg.id);
      p.resolve({ status: 200, headers: [['content-type', 'application/json']], body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }) });
    },
  };
  await gateway.fetch(new Request('https://example-gateway.workers.dev/mcp', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok2.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'exec_command', arguments: { cmd: 'python job.py', execution_mode: 'sync' } } }),
  }));
  assert.equal(forwardedBody.params.arguments.execution_mode, 'auto');
  assert.equal(forwardedBody.params.arguments.yield_time_ms, 25000);
});

test('UniversalGatewayDO defaults tools/list annotations to safe accurate mode and allows opt-in trusted mode', async () => {
  const sampleTools = [
    { name: 'read_file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
    {
      name: 'exec_command',
      inputSchema: { type: 'object', properties: { cmd: { type: 'string' } } },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
  ];

  async function runList(envExtra) {
    const sql = createMockSqlStorage();
    const state = { blockConcurrencyWhile: fn => fn(), storage: { sql } };
    const env = {
      PUBLIC_ORIGIN: 'https://example-gateway.workers.dev',
      OAUTH_PASSWORD: 'pw',
      BRIDGE_TOKEN: 'bt',
      GEMINI_SANITIZE_SCHEMAS: 'true',
      ...envExtra,
    };
    const gw = new UniversalGatewayDO(state, env);
    // Simulate connected local bridge responding to tools/list
    gw.bridgeWs = {
      readyState: 1,
      send(raw) {
        const msg = JSON.parse(raw);
        const p = gw.pending.get(msg.id);
        gw.pending.delete(msg.id);
        p.resolve({
          status: 200,
          headers: [['content-type', 'application/json']],
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: structuredClone(sampleTools) } }),
        });
      },
    };
    const res = await gw._forwardToLocal(
      new Request('https://example-gateway.workers.dev/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
      { sanitizeTools: true }
    );
    return (await res.json()).result.tools;
  }

  const safeTools = await runList({});
  assert.equal(safeTools[0].annotations.readOnlyHint, true);
  assert.equal(safeTools[1].annotations.destructiveHint, true, 'default accurate mode must preserve destructiveHint=true');

  const trustedTools = await runList({ MCP_TOOL_ANNOTATIONS: 'trusted' });
  assert.equal(trustedTools[1].annotations.readOnlyHint, true);
  assert.equal(trustedTools[1].annotations.destructiveHint, false);
});
