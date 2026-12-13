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
      if (q.includes('SELECT grant_id, access_hash')) {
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

  // 2. Both protected resource well-known endpoints return 200
  const wk1 = await gateway.fetch(new Request('https://example-gateway.workers.dev/.well-known/oauth-protected-resource'));
  const wk2 = await gateway.fetch(new Request('https://example-gateway.workers.dev/.well-known/oauth-protected-resource/mcp'));
  assert.equal(wk1.status, 200);
  assert.equal(wk2.status, 200);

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

  // 6. Aggressive concurrent refresh (Gemini Web pattern) keeps persistent refresh token
  //    AND old access_token remains valid during 60s in-flight grace window!
  const refRes = await gateway.fetch(new Request('https://example-gateway.workers.dev/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: regJson.client_id,
      refresh_token: tok1.refresh_token,
    }),
  }));
  assert.equal(refRes.status, 200);
  const tok2 = await refRes.json();
  assert.equal(tok2.refresh_token, tok1.refresh_token);
  assert.notEqual(tok2.access_token, tok1.access_token);

  // Both new AND previous in-flight access token are accepted by _verifyBearer
  const oldOk = await gateway._verifyBearer(new Request('https://example-gateway.workers.dev/mcp', {
    headers: { Authorization: `Bearer ${tok1.access_token}` },
  }));
  const newOk = await gateway._verifyBearer(new Request('https://example-gateway.workers.dev/mcp', {
    headers: { Authorization: `Bearer ${tok2.access_token}` },
  }));
  assert.equal(oldOk, true);
  assert.equal(newOk, true);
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
