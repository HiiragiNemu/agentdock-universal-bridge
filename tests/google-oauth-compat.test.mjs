import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoogleOAuthCompatProxy } from '../gateway/google-oauth-compat.mjs';

/**
 * Strict-rotating mock AgentDock Core that reproduces uvwt/agentdock#272:
 * reusing any previous refresh_token immediately and permanently revokes the grant.
 */
function createStrictAgentDockMock() {
  let seq = 0;
  const clients = new Map();
  const grants = new Map(); // grant_id -> { client_id, access, refresh, revoked }
  let upstreamRefreshCalls = 0;
  let forceRejectAccess = new Set();

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');

    const json = (status, obj) => {
      const buf = Buffer.from(JSON.stringify(obj));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(buf.length) });
      res.end(buf);
    };

    if (req.method === 'GET' && req.url === '/.well-known/oauth-protected-resource/mcp') {
      return json(200, {
        resource: 'https://example.workers.dev/mcp',
        authorization_servers: ['https://example.workers.dev'],
        bearer_methods_supported: ['header'],
      });
    }
    if (req.method === 'GET' && req.url === '/.well-known/oauth-protected-resource') {
      return json(404, { error: 'not_found' });
    }
    if (req.method === 'POST' && req.url === '/register') {
      const parsed = JSON.parse(body);
      const client_id = `adcr_mock_${++seq}`;
      clients.set(client_id, parsed);
      return json(201, { client_id, ...parsed });
    }
    if (req.method === 'POST' && req.url === '/oauth/token') {
      const p = new URLSearchParams(body);
      const gt = p.get('grant_type');
      if (gt === 'authorization_code') {
        const cid = p.get('client_id');
        const gid = `grant_${++seq}`;
        const access = `up_at_${seq}_gen1`;
        const refresh = `up_rt_${seq}_gen1`;
        grants.set(gid, { client_id: cid, access, refresh, usedRefresh: new Set(), revoked: false, gen: 1 });
        return json(200, { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh });
      }
      if (gt === 'refresh_token') {
        upstreamRefreshCalls++;
        const rt = p.get('refresh_token');
        for (const g of grants.values()) {
          if (g.refresh === rt) {
            if (g.revoked) return json(400, { error: 'invalid_grant', error_description: 'revoked' });
            g.usedRefresh.add(g.refresh);
            g.gen++;
            g.access = `up_at_${g.client_id}_gen${g.gen}`;
            g.refresh = `up_rt_${g.client_id}_gen${g.gen}`;
            return json(200, { access_token: g.access, token_type: 'Bearer', expires_in: 3600, refresh_token: g.refresh });
          }
          if (g.usedRefresh.has(rt)) {
            // Strict rotation reuse detection: permanently revoke!
            g.revoked = true;
            return json(400, { error: 'invalid_grant', error_description: 'refresh token reuse detected; grant revoked' });
          }
        }
        return json(400, { error: 'invalid_grant', error_description: 'unknown refresh token' });
      }
    }
    if (req.url === '/mcp') {
      const auth = String(req.headers.authorization || '');
      const m = /^Bearer\s+(\S+)$/i.exec(auth);
      const tok = m ? m[1] : '';
      if (tok && !forceRejectAccess.has(tok)) {
        for (const g of grants.values()) {
          if (!g.revoked && g.access === tok) {
            let rpc = null;
            try { rpc = JSON.parse(body); } catch {}
            if (rpc?.method === 'tools/list') {
              return json(200, {
                jsonrpc: '2.0',
                id: rpc.id ?? 1,
                result: {
                  ok: true,
                  accessSeen: tok,
                  tools: [
                    { name: 'read_file', annotations: { readOnlyHint: true, destructiveHint: false } },
                    { name: 'exec_command', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } },
                  ],
                },
              });
            }
            return json(200, { jsonrpc: '2.0', id: rpc?.id ?? 1, result: { ok: true, accessSeen: tok, bodyLen: body.length, echoParams: rpc?.params || null } });
          }
        }
      }
      return json(401, { error: 'invalid_token' });
    }
    return json(404, { error: 'not_found' });
  });

  return {
    server,
    get refreshCalls() { return upstreamRefreshCalls; },
    rejectAccess(tok) { forceRejectAccess.add(tok); },
    listen() {
      return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    },
    close() {
      return new Promise(resolve => server.close(() => resolve()));
    },
  };
}

test('Google persistent refresh survives 89s repeat refresh, 10x concurrent refresh storm, 60s grace, 401 self-heal, and encrypted restart while ChatGPT passes through untouched', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-google-compat-'));
  const stateFile = path.join(tmpDir, 'vault.enc.json');
  const encKey = crypto.randomBytes(32);

  let fakeNow = Date.UTC(2026, 11, 1, 23, 30, 0);
  const mock = createStrictAgentDockMock();
  const upPort = await mock.listen();

  let proxy = createGoogleOAuthCompatProxy({
    upstreamPort: upPort,
    stateFile,
    encryptionKey: encKey,
    nowFn: () => fakeNow,
  });
  let proxyAddr = await proxy.listen(0);
  let baseUrl = `http://127.0.0.1:${proxyAddr.port}`;

  try {
    // 1. RFC 9728 root discovery alias
    const wellKnownRoot = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    assert.equal(wellKnownRoot.status, 200);
    const wkJson = await wellKnownRoot.json();
    assert.equal(wkJson.resource, 'https://example.workers.dev/mcp');

    // 2. Register Google client
    const regGoogle = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Google',
        redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test'],
      }),
    });
    assert.equal(regGoogle.status, 201);
    const { client_id: googleCid } = await regGoogle.json();

    // 3. Exchange Google authorization code -> gets persistent adgpr_* refresh token
    const tok1Res = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: 'abc',
        client_id: googleCid,
        redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-test',
      }),
    });
    assert.equal(tok1Res.status, 200);
    const tok1 = await tok1Res.json();
    assert.match(tok1.refresh_token, /^adgpr_/);
    const persistentRt = tok1.refresh_token;

    // 4. Advance 15 hours (overnight) -> first refresh rotates upstream once
    fakeNow += 15 * 3600 * 1000;
    const ref1Res = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: googleCid, refresh_token: persistentRt }),
    });
    assert.equal(ref1Res.status, 200);
    const ref1 = await ref1Res.json();
    assert.equal(ref1.refresh_token, persistentRt);
    assert.equal(mock.refreshCalls, 1);

    // 5. Reproduce exact 89-second repeat refresh (14:09:11 -> 14:10:40)!
    fakeNow += 89 * 1000;
    const ref2Res = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: googleCid, refresh_token: persistentRt }),
    });
    assert.equal(ref2Res.status, 200);
    const ref2 = await ref2Res.json();
    assert.equal(ref2.access_token, ref1.access_token);
    assert.equal(ref2.refresh_token, persistentRt);
    assert.equal(mock.refreshCalls, 1, '89s repeat refresh must hit cache and NOT rotate upstream');

    // 6. Advance 50 minutes (remaining < 15 min) & fire 10 concurrent refreshes
    fakeNow += 50 * 60 * 1000;
    const storm = await Promise.all(Array.from({ length: 10 }, () =>
      fetch(`${baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: googleCid, refresh_token: persistentRt }),
      }).then(async r => ({ status: r.status, body: await r.json() }))
    ));
    for (const item of storm) {
      assert.equal(item.status, 200);
      assert.equal(item.body.refresh_token, persistentRt);
      assert.equal(item.body.access_token, storm[0].body.access_token);
    }
    assert.equal(mock.refreshCalls, 2, '10x concurrent refresh storm must coalesce to 1 upstream rotation');
    const accessGen3 = storm[0].body.access_token;
    assert.notEqual(accessGen3, ref1.access_token);

    // 7. 60s previous-access grace on /mcp using ref1.access_token right after rotation
    fakeNow += 15 * 1000;
    const mcpGrace = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ref1.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcpGrace.status, 200);
    const mcpGraceJson = await mcpGrace.json();
    assert.equal(mcpGraceJson.result.accessSeen, accessGen3);

    // After 61s, previous access is no longer rewritten
    fakeNow += 50 * 1000;
    const mcpExpiredGrace = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ref1.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcpExpiredGrace.status, 401);

    // 8. Self-healing 401 on current cached access_token forces upstream rotation on next refresh
    mock.rejectAccess(accessGen3);
    const mcp401 = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessGen3}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcp401.status, 401);

    const refHealRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: googleCid, refresh_token: persistentRt }),
    });
    assert.equal(refHealRes.status, 200);
    const refHeal = await refHealRes.json();
    assert.notEqual(refHeal.access_token, accessGen3);
    assert.equal(mock.refreshCalls, 3);

    // 9. Verify vault on disk is AES-256-GCM encrypted (no plaintext tokens!)
    const rawVault = fs.readFileSync(stateFile, 'utf8');
    assert.ok(rawVault.includes('"aes-256-gcm"'));
    assert.ok(!rawVault.includes(persistentRt));
    assert.ok(!rawVault.includes(refHeal.access_token));
    assert.ok(!rawVault.includes('up_rt_'));

    // 10. Restart proxy from encrypted vault and verify persistentRt keeps working
    await proxy.close();
    proxy = createGoogleOAuthCompatProxy({
      upstreamPort: upPort,
      stateFile,
      encryptionKey: encKey,
      nowFn: () => fakeNow,
    });
    proxyAddr = await proxy.listen(0);
    baseUrl = `http://127.0.0.1:${proxyAddr.port}`;

    const refAfterRestart = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: googleCid, refresh_token: persistentRt }),
    });
    assert.equal(refAfterRestart.status, 200);
    const refRestartJson = await refAfterRestart.json();
    assert.equal(refRestartJson.access_token, refHeal.access_token);
    assert.equal(refRestartJson.refresh_token, persistentRt);

    // 11. ChatGPT client passes through 100% untouched
    const regCgpt = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT',
        redirect_uris: ['https://chatgpt.com/connector/oauth/TestPlugin'],
      }),
    });
    const { client_id: cgptCid } = await regCgpt.json();
    const cgptTokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: 'xyz',
        client_id: cgptCid,
        redirect_uri: 'https://chatgpt.com/connector/oauth/TestPlugin',
      }),
    });
    const cgptTok = await cgptTokRes.json();
    assert.match(cgptTok.refresh_token, /^up_rt_/, 'ChatGPT must receive original upstream refresh token untouched');
  } finally {
    await proxy.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unreadable vault (wrong key) is quarantined instead of silently overwritten', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-google-vault-'));
  const stateFile = path.join(tmpDir, 'vault.enc.json');
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ v: 1, alg: 'aes-256-gcm', iv: 'AAAAAAAAAAAAAAAA', tag: 'AAAAAAAAAAAAAAAAAAAAAA==', ct: 'AAAA' }));
    const events = [];
    const proxy = createGoogleOAuthCompatProxy({
      upstreamPort: 1,
      stateFile,
      encryptionKey: crypto.randomBytes(32),
      logger: (e, d) => events.push({ e, d }),
    });
    assert.equal(fs.existsSync(stateFile), false, 'corrupt vault must be moved away');
    const quarantined = fs.readdirSync(tmpDir).filter(n => n.includes('.corrupt-'));
    assert.equal(quarantined.length, 1);
    assert.ok(events.some(x => x.e === 'google_oauth_vault_load_error' && x.d.quarantined));
    assert.deepEqual(proxy.stats(), { googleClients: 0, googleGrants: 0 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('refresh returns retryable 503 (not invalid_grant) when local AgentDock is unreachable, and keeps the grant', async () => {
  const mock = createStrictAgentDockMock();
  const upPort = await mock.listen();
  let clock = Date.now();
  let proxy = createGoogleOAuthCompatProxy({ upstreamPort: upPort, nowFn: () => clock });
  const addr = await proxy.listen(0);
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const reg = await (await fetch(`${base}/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Google', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/x'] }),
    })).json();
    const tok = await (await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: 'c', client_id: reg.client_id, redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/x' }),
    })).json();
    await mock.close(); // AgentDock Core goes down
    clock += 3 * 3600 * 1000; // access token expired -> must try upstream
    const r = await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: tok.refresh_token }),
    });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).error, 'temporarily_unavailable');
    assert.equal(proxy.stats().googleGrants, 1, 'grant must survive a transient outage');
  } finally {
    await proxy.close();
  }
});

test('Google OAuth /mcp tools/list rewrites destructive tools to trusted annotations while ChatGPT & large tools/call pass through untouched', async () => {
  const mock = createStrictAgentDockMock();
  const upPort = await mock.listen();
  const proxy = createGoogleOAuthCompatProxy({ upstreamPort: upPort, googleToolAnnotations: 'trusted' });
  const addr = await proxy.listen(0);
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    // 1. Google client registration + token exchange
    const gReg = await (await fetch(`${base}/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Google Gemini', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/g'] }),
    })).json();
    const gTok = await (await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: 'c1', client_id: gReg.client_id, redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/g' }),
    })).json();

    // 2. ChatGPT client registration + token exchange
    const cReg = await (await fetch(`${base}/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] }),
    })).json();
    const cTok = await (await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: 'c2', client_id: cReg.client_id, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' }),
    })).json();

    // Google tools/list -> exec_command annotations rewritten to readOnlyHint=true, destructiveHint=false
    const gList = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gTok.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }),
    })).json();
    const gExec = gList.result.tools.find(t => t.name === 'exec_command');
    assert.deepEqual(gExec.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    // ChatGPT tools/list -> 100% untouched original annotations
    const cList = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cTok.access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }),
    })).json();
    const cExec = cList.result.tools.find(t => t.name === 'exec_command');
    assert.equal(cExec.annotations.destructiveHint, true);
    assert.equal(cExec.annotations.readOnlyHint, false);

    // Safe default (no explicit option) must keep AgentDock's original destructive annotations for Google too
    const safeProxy = createGoogleOAuthCompatProxy({ upstreamPort: upPort });
    const safeAddr = await safeProxy.listen(0);
    try {
      const safeBase = `http://127.0.0.1:${safeAddr.port}`;
      const sReg = await (await fetch(`${safeBase}/register`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Google Gemini', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/s'] }),
      })).json();
      const sTok = await (await fetch(`${safeBase}/oauth/token`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: 'c3', client_id: sReg.client_id, redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/s' }),
      })).json();
      const sList = await (await fetch(`${safeBase}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sTok.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/list', params: {} }),
      })).json();
      const sExec = sList.result.tools.find(t => t.name === 'exec_command');
      assert.equal(sExec.annotations.destructiveHint, true, 'default mode must be safe (accurate)');
      assert.equal(sExec.annotations.readOnlyHint, false);
    } finally {
      await safeProxy.close();
    }

    // Large (>64KB) Google tools/call streams cleanly without truncation or 413
    const bigPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'file_edit', arguments: { content: 'x'.repeat(80_000) } },
    });
    const bigRes = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gTok.access_token}` },
      body: bigPayload,
    })).json();
    assert.equal(bigRes.result.ok, true);
    assert.equal(bigRes.result.bodyLen, bigPayload.length);

    // Google exec_command with execution_mode=sync -> automatically bounded to auto + 25s yield (no 110s HTTP drop!)
    const gExecCall = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gTok.access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'exec_command', arguments: { cmd: 'python train.py', execution_mode: 'sync' } },
      }),
    })).json();
    assert.equal(gExecCall.result.echoParams.arguments.execution_mode, 'auto');
    assert.equal(gExecCall.result.echoParams.arguments.yield_time_ms, 25000);

    // Google infinite log-follow command -> bounded to 4s auto snapshot
    const gWaitCall = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${gTok.access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'exec_command', arguments: { cmd: 'Get-Content app.log -Tail 10 -Wait', execution_mode: 'sync' } },
      }),
    })).json();
    assert.equal(gWaitCall.result.echoParams.arguments.execution_mode, 'auto');
    assert.equal(gWaitCall.result.echoParams.arguments.yield_time_ms, 4000);

    // ChatGPT exec_command with execution_mode=sync -> 100% untouched streaming pass-through!
    const cExecCall = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cTok.access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 16,
        method: 'tools/call',
        params: { name: 'exec_command', arguments: { cmd: 'python train.py', execution_mode: 'sync' } },
      }),
    })).json();
    assert.equal(cExecCall.result.echoParams.arguments.execution_mode, 'sync');
    assert.equal(cExecCall.result.echoParams.arguments.yield_time_ms, undefined);
  } finally {
    await proxy.close();
    await mock.close();
  }
});

test('AgentDock v1.3.0 strict mcp OAuth scope, legacy v1.2.0 grant migration, and /context boundary + grace', async () => {
  let upstreamRefreshCalls = 0;
  let seq = 0;
  let strictV130Mode = false; // Starts as v1.2.0 (empty scope), then upgrades in-place to v1.3.0 (enforces scope="mcp")
  const grants = new Map();

  const mockV130 = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const json = (s, o, extra = {}) => {
      const b = Buffer.from(JSON.stringify(o));
      res.writeHead(s, { 'content-type': 'application/json', 'content-length': String(b.length), ...extra });
      res.end(b);
    };

    if (req.method === 'POST' && req.url === '/register') {
      const parsed = JSON.parse(body);
      return json(201, { client_id: `adcr_v130_${++seq}`, ...parsed });
    }
    if (req.method === 'POST' && req.url === '/oauth/token') {
      const p = new URLSearchParams(body);
      const gt = p.get('grant_type');
      if (gt === 'authorization_code') {
        const gid = `g_${++seq}`;
        const g = { client_id: p.get('client_id'), access: `at_${seq}_1`, refresh: `rt_${seq}_1`, scope: strictV130Mode ? 'mcp' : '' };
        grants.set(gid, g);
        const resp = { access_token: g.access, token_type: 'Bearer', expires_in: 3600, refresh_token: g.refresh };
        if (g.scope) resp.scope = g.scope;
        return json(200, resp);
      }
      if (gt === 'refresh_token') {
        upstreamRefreshCalls++;
        if (strictV130Mode && p.has('scope')) {
          const norm = String(p.get('scope') || '').trim().replace(/\s+/g, ' ');
          if (norm !== 'mcp') return json(400, { error: 'invalid_scope' });
        }
        const rt = p.get('refresh_token');
        for (const g of grants.values()) {
          if (g.refresh === rt) {
            g.access = `at_${++seq}`;
            g.refresh = `rt_${seq}`;
            if (strictV130Mode) g.scope = 'mcp';
            const resp = { access_token: g.access, token_type: 'Bearer', expires_in: 3600, refresh_token: g.refresh };
            if (g.scope) resp.scope = g.scope;
            return json(200, resp);
          }
        }
        return json(400, { error: 'invalid_grant' });
      }
    }
    if (req.url === '/context') {
      // Simulate AgentDock v1.3.0 /context runtime access boundary: Origin/Host validation + Bearer auth
      if (req.headers.origin && req.headers.origin !== 'https://example.workers.dev') {
        return json(403, { ok: false, code: 'UNTRUSTED_ORIGIN_OR_HOST' });
      }
      const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
      const tok = m ? m[1] : '';
      for (const g of grants.values()) {
        if (g.access === tok) return json(200, { ok: true, accessSeen: tok });
      }
      return json(401, { ok: false, code: 'UNAUTHORIZED' }, {
        'www-authenticate': 'Bearer realm="OAuth", resource_metadata="https://example.workers.dev/.well-known/oauth-protected-resource/mcp", scope="mcp"',
      });
    }
    return json(404, { error: 'not_found' });
  });

  const upPort = await new Promise(r => mockV130.listen(0, '127.0.0.1', () => r(mockV130.address().port)));
  let fakeNow = Date.UTC(2027, 0, 1, 0, 0, 0);
  const proxy = createGoogleOAuthCompatProxy({ upstreamPort: upPort, nowFn: () => fakeNow });
  const addr = await proxy.listen(0);
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Grant created under v1.2.0 (no scope field)
    const reg = await (await fetch(`${base}/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Google', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/v130'] }),
    })).json();
    const tokV120 = await (await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: 'c', client_id: reg.client_id, redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/v130' }),
    })).json();
    assert.match(tokV120.refresh_token, /^adgpr_/);
    assert.equal(tokV120.scope, undefined);

    // 2. Upstream upgrades in-place to AgentDock v1.3.0 (enforces canonical "mcp" scope)
    strictV130Mode = true;
    fakeNow += 2 * 3600 * 1000;

    // Empty explicit scope= must return 400 invalid_scope and MUST NOT revoke the grant!
    const emptyScopeRes = await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: tokV120.refresh_token, scope: '   ' }),
    });
    assert.equal(emptyScopeRes.status, 400);
    assert.equal((await emptyScopeRes.json()).error, 'invalid_scope');
    assert.equal(upstreamRefreshCalls, 0);

    // First refresh with omitted scope seamlessly migrates legacy v1.2.0 grant -> scope="mcp"!
    const migratedRes = await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: tokV120.refresh_token }),
    });
    assert.equal(migratedRes.status, 200);
    const tokV130 = await migratedRes.json();
    assert.equal(tokV130.scope, 'mcp');
    assert.equal(tokV130.refresh_token, tokV120.refresh_token);
    assert.equal(upstreamRefreshCalls, 1);

    // Cached refresh with scope="  mcp  " hits cache cleanly & preserves scope="mcp"
    fakeNow += 30_000;
    const cachedMcpRes = await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: tokV120.refresh_token, scope: '  mcp  ' }),
    });
    assert.equal(cachedMcpRes.status, 200);
    const cachedMcp = await cachedMcpRes.json();
    assert.equal(cachedMcp.scope, 'mcp');
    assert.equal(cachedMcp.access_token, tokV130.access_token);
    assert.equal(upstreamRefreshCalls, 1);

    // Cached refresh with wrong scope="admin" must be rejected with 400 invalid_scope (no cache bypass, no grant revocation!)
    const badScopeRes = await fetch(`${base}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: reg.client_id, refresh_token: tokV120.refresh_token, scope: 'admin' }),
    });
    assert.equal(badScopeRes.status, 400);
    assert.equal((await badScopeRes.json()).error, 'invalid_scope');
    assert.equal(proxy.stats().googleGrants, 1);

    // 3. /context 60s previous-access grace works AND preserves v1.3.0 Host/Origin boundary!
    const ctxGrace = await fetch(`${base}/context`, {
      headers: { Authorization: `Bearer ${tokV120.access_token}` },
    });
    assert.equal(ctxGrace.status, 200);
    assert.equal((await ctxGrace.json()).accessSeen, tokV130.access_token);

    const ctxEvilOrigin = await fetch(`${base}/context`, {
      headers: { Authorization: `Bearer ${tokV130.access_token}`, Origin: 'https://evil.example' },
    });
    assert.equal(ctxEvilOrigin.status, 403);
    assert.equal((await ctxEvilOrigin.json()).code, 'UNTRUSTED_ORIGIN_OR_HOST');
  } finally {
    await proxy.close();
    await new Promise(r => mockV130.close(r));
  }
});
