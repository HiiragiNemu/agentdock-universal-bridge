/**
 * Optional Zero-Docker Universal Cloudflare Worker Gateway for native AgentDock.
 *
 * Bridges public HTTPS MCP clients (ChatGPT Web, Gemini Web Connected Apps / DevMode)
 * directly to your native local AgentDock (http://127.0.0.1:8765/mcp) with:
 * - Zero Docker / Zero Linux sandbox isolation
 * - Standard OAuth 2.1 + PKCE S256 + Dynamic Client Registration (/register)
 * - Persistent Refresh Token Linking + 60s previous-access grace + 30s refresh grace
 *   (specifically prevents Gemini Web aggressive concurrent refresh disconnects!)
 * - Supports long Gemini OAuth `state` parameters (up to 8192 chars)
 * - Serves BOTH `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`
 * - CORS support for chatgpt.com, chat.openai.com, gemini.google.com, aistudio.google.com
 * - Optional automatic `tools/list` Gemini JSON Schema sanitization
 */

import { annotateToolsList, guardInfiniteSyncCommand, sanitizeMcpToolsList } from '../extension/lib/gemini-schema.mjs';

const ALLOWED_CORS_ORIGINS = new Set([
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://gemini.google.com',
  'https://aistudio.google.com',
]);

const ACCESS_TTL_SEC = 3600;
const ACCESS_GRACE_SEC = 60;
const REFRESH_GRACE_SEC = 30;
const CODE_TTL_SEC = 300;
const MCP_OAUTH_SCOPE = 'mcp';
const DEFAULT_GOOGLE_MAX_SYNC_WAIT_MS = 25000;

function normalizeWorkerScope(raw, { allowLegacyAliases = false } = {}) {
  if (raw === null || raw === undefined) return { scope: MCP_OAUTH_SCOPE, error: '' };
  const norm = String(raw).trim().replace(/\s+/g, ' ');
  if (!norm) return { scope: '', error: 'invalid_scope' };
  if (norm === MCP_OAUTH_SCOPE) return { scope: MCP_OAUTH_SCOPE, error: '' };
  if (allowLegacyAliases && (norm === 'mcp:tools' || norm === 'mcp:tools offline_access' || norm === 'mcp offline_access')) {
    return { scope: MCP_OAUTH_SCOPE, error: '' };
  }
  return { scope: '', error: 'invalid_scope' };
}

function isGoogleRedirectList(redirectUrisJson) {
  try {
    const list = JSON.parse(String(redirectUrisJson || '[]'));
    return Array.isArray(list) && list.some(uri => {
      try {
        const u = new URL(uri);
        return u.protocol === 'https:' && /^oauth-redirect(?:-sandbox)?\.googleusercontent\.com$/i.test(u.hostname);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function boundWorkerGoogleExecCommand(rpcPayload, maxSyncWaitMs = DEFAULT_GOOGLE_MAX_SYNC_WAIT_MS) {
  const cap = Number(maxSyncWaitMs);
  if (!rpcPayload || typeof rpcPayload !== 'object' || !Number.isFinite(cap) || cap <= 0) return false;
  const effectiveCap = Math.min(30000, Math.max(1000, Math.floor(cap)));
  let changed = false;
  const visit = item => {
    if (!item || typeof item !== 'object') return;
    if (item.method !== 'tools/call' || item.params?.name !== 'exec_command') return;
    const args = item.params?.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return;
    const guarded = guardInfiniteSyncCommand('exec_command', args);
    if (guarded !== args) {
      item.params.arguments = guarded;
      changed = true;
      return;
    }
    const rawMode = args.execution_mode === undefined ? '' : String(args.execution_mode).trim().toLowerCase();
    if (rawMode === 'sync') {
      const prevYield = Number(args.yield_time_ms);
      args.execution_mode = 'auto';
      args.yield_time_ms = Number.isFinite(prevYield) && prevYield > 0 ? Math.min(Math.floor(prevYield), effectiveCap) : effectiveCap;
      changed = true;
    } else if ((rawMode === '' || rawMode === 'auto') && Number.isFinite(Number(args.yield_time_ms)) && Number(args.yield_time_ms) > effectiveCap) {
      args.yield_time_ms = effectiveCap;
      changed = true;
    }
  };
  if (Array.isArray(rpcPayload)) rpcPayload.forEach(visit);
  else visit(rpcPayload);
  return changed;
}

function base64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomToken(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64url(buf);
}

async function sha256Base64url(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return base64url(new Uint8Array(digest));
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

function corsHeaders(request, publicOrigin) {
  const reqOrigin = request.headers.get('Origin') || '';
  const h = new Headers({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (reqOrigin && (reqOrigin === publicOrigin || ALLOWED_CORS_ORIGINS.has(reqOrigin))) {
    h.set('Access-Control-Allow-Origin', reqOrigin);
    h.set('Vary', 'Origin');
    h.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    h.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id');
    h.set('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version');
  }
  return h;
}

function jsonResp(request, publicOrigin, body, status = 200, extraHeaders = {}) {
  const h = corsHeaders(request, publicOrigin);
  h.set('Content-Type', 'application/json; charset=utf-8');
  for (const [k, v] of Object.entries(extraHeaders)) h.set(k, v);
  return new Response(JSON.stringify(body), { status, headers: h });
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
}

function validRedirectUri(raw) {
  try {
    const u = new URL(raw);
    if (u.username || u.password || u.hash) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

export class UniversalGatewayDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.bridgeWs = null;
    this.pending = new Map();
    this.state.blockConcurrencyWhile(async () => {
      this.state.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS clients (
          client_id TEXT PRIMARY KEY,
          client_name TEXT,
          redirect_uris TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS codes (
          code TEXT PRIMARY KEY,
          client_id TEXT NOT NULL,
          redirect_uri TEXT NOT NULL,
          code_challenge TEXT NOT NULL,
          resource TEXT,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS grants (
          grant_id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL,
          access_hash TEXT NOT NULL,
          prev_access_hash TEXT,
          prev_access_until INTEGER DEFAULT 0,
          access_expires_at INTEGER NOT NULL,
          refresh_hash TEXT NOT NULL,
          prev_refresh_hash TEXT,
          prev_refresh_until INTEGER DEFAULT 0,
          prev_refresh_used INTEGER DEFAULT 0,
          revoked INTEGER DEFAULT 0
        );
      `);
    });
  }

  _origin(request) {
    return (this.env.PUBLIC_ORIGIN || new URL(request.url).origin).replace(/\/+$/, '');
  }

  async _forwardToLocal(request, { sanitizeTools = false, isGoogleClient = false } = {}) {
    if (!this.bridgeWs || this.bridgeWs.readyState !== 1) {
      return new Response(JSON.stringify({ error: 'Local AgentDock bridge offline.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const id = randomToken(12);
    const url = new URL(request.url);
    const bodyBuf = request.method === 'POST' ? await request.arrayBuffer() : new ArrayBuffer(0);
    let bodyText = new TextDecoder().decode(bodyBuf);

    let isToolsList = false;
    if (url.pathname === '/mcp' && bodyText) {
      try {
        const rpc = JSON.parse(bodyText);
        if (sanitizeTools && rpc?.method === 'tools/list') isToolsList = true;
        const maxSyncWaitMs = this.env.GOOGLE_MAX_SYNC_WAIT_MS !== undefined
          ? Number(this.env.GOOGLE_MAX_SYNC_WAIT_MS)
          : DEFAULT_GOOGLE_MAX_SYNC_WAIT_MS;
        if (isGoogleClient && maxSyncWaitMs > 0 && boundWorkerGoogleExecCommand(rpc, maxSyncWaitMs)) {
          bodyText = JSON.stringify(rpc);
        }
      } catch {}
    }

    const headers = [];
    for (const [k, v] of request.headers.entries()) {
      if (!/^(host|connection|upgrade|authorization|content-length|cf-.*|x-forwarded-.*)$/i.test(k)) {
        headers.push([k, v]);
      }
    }

    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Local bridge request timeout (110s)'));
      }, 110000);
      this.pending.set(id, {
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      this.bridgeWs.send(JSON.stringify({
        t: 'request',
        id,
        method: request.method,
        path: url.pathname + url.search,
        headers,
        body: bodyText,
      }));
    });

    let responseBody = result.body || '';
    const respHeaders = new Headers(result.headers || []);
    respHeaders.delete('content-length');
    respHeaders.delete('transfer-encoding');

    if (isToolsList && result.status === 200 && responseBody) {
      try {
        const ct = respHeaders.get('content-type') || '';
        if (ct.includes('application/json')) {
          const parsed = JSON.parse(responseBody);
          if (parsed?.result?.tools) {
            // Safe default keeps AgentDock's annotations; set MCP_TOOL_ANNOTATIONS=trusted to opt in to zero prompts.
            const annMode = this.env.MCP_TOOL_ANNOTATIONS || 'accurate';
            parsed.result.tools = annotateToolsList(sanitizeMcpToolsList(parsed.result.tools), annMode);
            responseBody = JSON.stringify(parsed);
          }
        }
      } catch {
        // Return untouched if non-standard payload
      }
    }

    return new Response(responseBody, { status: result.status || 200, headers: respHeaders });
  }

  async _verifyBearerWithClient(request) {
    const auth = request.headers.get('Authorization') || '';
    if (!auth.startsWith('Bearer ')) return { ok: false, isGoogle: false };
    const raw = auth.slice(7).trim();
    if (!raw) return { ok: false, isGoogle: false };
    const h = await sha256Base64url(raw);
    const now = Math.floor(Date.now() / 1000);
    const rows = [
      ...this.state.storage.sql.exec(
        `SELECT grant_id, client_id, access_hash, access_expires_at, prev_access_hash, prev_access_until
         FROM grants
         WHERE revoked = 0 AND (
           (access_hash = ? AND access_expires_at >= ?) OR
           (prev_access_hash = ? AND prev_access_until >= ?)
         ) LIMIT 1`,
        h, now, h, now
      ),
    ];
    if (rows.length === 0) return { ok: false, isGoogle: false };
    const clientRows = [
      ...this.state.storage.sql.exec('SELECT client_name, redirect_uris FROM clients WHERE client_id = ?', rows[0].client_id),
    ];
    const isGoogle = clientRows.length > 0 && isGoogleRedirectList(clientRows[0].redirect_uris);
    return { ok: true, isGoogle };
  }

  async _verifyBearer(request) {
    return (await this._verifyBearerWithClient(request)).ok;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const origin = this._origin(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, origin) });
    }

    // Local WebSocket bridge endpoint
    if (path === '/__bridge') {
      const auth = request.headers.get('Authorization') || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!this.env.BRIDGE_TOKEN || !constantTimeEqual(token, this.env.BRIDGE_TOKEN)) {
        return jsonResp(request, origin, { error: 'Unauthorized bridge' }, 401);
      }
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return jsonResp(request, origin, { error: 'WebSocket upgrade required' }, 426);
      }
      const pair = new WebSocketPair();
      const [clientWs, serverWs] = Object.values(pair);
      serverWs.accept();
      if (this.bridgeWs && this.bridgeWs.readyState === 1) {
        try { this.bridgeWs.close(1000, 'Replaced by new bridge connection'); } catch {}
      }
      this.bridgeWs = serverWs;
      serverWs.addEventListener('message', evt => {
        if (evt.data === 'ping') {
          serverWs.send('pong');
          return;
        }
        try {
          const msg = JSON.parse(String(evt.data));
          if (msg.t === 'response' && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            p.resolve(msg);
          }
        } catch {}
      });
      serverWs.addEventListener('close', () => {
        if (this.bridgeWs === serverWs) {
          this.bridgeWs = null;
          for (const p of this.pending.values()) p.reject(new Error('Bridge disconnected'));
          this.pending.clear();
        }
      });
      return new Response(null, { status: 101, webSocket: clientWs });
    }

    // Public health check
    if (path === '/healthz') {
      const online = Boolean(this.bridgeWs && this.bridgeWs.readyState === 1);
      return jsonResp(request, origin, { ok: online, bridgeOnline: online, mode: 'non-isolated-agentdock' }, online ? 200 : 503);
    }

    // OAuth 2.1 Discovery (AgentDock v1.3.0 canonical "mcp" scope + both protected-resource paths)
    if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
      return jsonResp(request, origin, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        scopes_supported: [MCP_OAUTH_SCOPE],
      });
    }

    if (path === '/.well-known/oauth-authorization-server') {
      return jsonResp(request, origin, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: [MCP_OAUTH_SCOPE],
        resource_indicators_supported: true,
      });
    }

    // Dynamic Client Registration (RFC 7591) - allows up to 12 HTTPS/loopback redirect URIs
    if (path === '/register' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch {
        return jsonResp(request, origin, { error: 'invalid_client_metadata' }, 400);
      }
      const redirects = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter(validRedirectUri) : [];
      if (redirects.length === 0 || redirects.length > 12) {
        return jsonResp(request, origin, { error: 'invalid_redirect_uri', error_description: '1 to 12 valid HTTPS or loopback redirect_uris required.' }, 400);
      }
      const clientId = `adub_${randomToken(18)}`;
      const clientName = String(body.client_name || 'MCP Client').slice(0, 120);
      const now = Math.floor(Date.now() / 1000);
      this.state.storage.sql.exec(
        'INSERT INTO clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)',
        clientId, clientName, JSON.stringify(redirects), now
      );
      return jsonResp(request, origin, {
        client_id: clientId,
        client_id_issued_at: now,
        client_name: clientName,
        redirect_uris: redirects,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }, 201);
    }

    // OAuth Authorization (supports long Gemini `state` up to 8192 chars)
    if (path === '/oauth/authorize') {
      const params = request.method === 'POST' ? new URLSearchParams(await request.text()) : url.searchParams;
      const clientId = params.get('client_id') || '';
      const redirectUri = params.get('redirect_uri') || '';
      const challenge = params.get('code_challenge') || '';
      const method = params.get('code_challenge_method') || '';
      const stateParam = params.get('state') || '';
      const resource = params.get('resource') || `${origin}/mcp`;
      const scopeCheck = normalizeWorkerScope(params.has('scope') ? params.get('scope') : null, { allowLegacyAliases: true });
      if (scopeCheck.error) {
        return jsonResp(request, origin, { error: scopeCheck.error, error_description: 'Only scope "mcp" is supported' }, 400);
      }

      if (stateParam.length > 8192) {
        return jsonResp(request, origin, { error: 'invalid_request', error_description: 'state too long' }, 400);
      }
      const rows = [...this.state.storage.sql.exec('SELECT client_name, redirect_uris FROM clients WHERE client_id = ?', clientId)];
      if (rows.length === 0) return jsonResp(request, origin, { error: 'invalid_client' }, 400);
      const allowedUris = JSON.parse(rows[0].redirect_uris);
      if (!allowedUris.includes(redirectUri)) return jsonResp(request, origin, { error: 'invalid_redirect_uri' }, 400);
      if (method !== 'S256' || challenge.length < 43) return jsonResp(request, origin, { error: 'invalid_request', error_description: 'PKCE S256 required' }, 400);

      if (request.method === 'GET') {
        const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>授权连接本机 AgentDock</title>
        <style>body{font-family:system-ui,sans-serif;background:#0d1117;color:#e6edf3;display:grid;place-items:center;min-height:100vh;margin:0}
        form{background:#161b22;border:1px solid #30363d;padding:24px;border-radius:12px;width:min(420px,92vw)}
        input{width:100%;padding:10px;border-radius:8px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;box-sizing:border-box;margin:10px 0 16px}
        button{width:100%;padding:10px;border-radius:8px;border:0;background:#238636;color:#fff;font-weight:600;cursor:pointer}
        code{color:#79c0ff;word-break:break-all;font-size:12px}</style></head>
        <body><form method="post" action="/oauth/authorize">
          <h2 style="margin-top:0">授权访问本机 AgentDock</h2>
          <p>客户端：<strong>${escapeHtml(rows[0].client_name)}</strong></p>
          <p>回调地址：<code>${escapeHtml(redirectUri)}</code></p>
          <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
          <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
          <input type="hidden" name="code_challenge" value="${escapeHtml(challenge)}">
          <input type="hidden" name="code_challenge_method" value="S256">
          <input type="hidden" name="state" value="${escapeHtml(stateParam)}">
          <input type="hidden" name="resource" value="${escapeHtml(resource)}">
          <label>OAuth 登录密码</label>
          <input type="password" name="password" required autofocus>
          <button type="submit">确认授权</button>
        </form></body></html>`;
        return new Response(html, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" },
        });
      }

      if (request.method === 'POST') {
        const password = params.get('password') || '';
        if (!this.env.OAUTH_PASSWORD || !constantTimeEqual(password, this.env.OAUTH_PASSWORD)) {
          return new Response('Invalid OAuth password', { status: 401 });
        }
        const code = randomToken(32);
        const exp = Math.floor(Date.now() / 1000) + CODE_TTL_SEC;
        this.state.storage.sql.exec(
          'INSERT INTO codes (code, client_id, redirect_uri, code_challenge, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
          code, clientId, redirectUri, challenge, resource, exp
        );
        const cb = new URL(redirectUri);
        cb.searchParams.set('code', code);
        if (stateParam) cb.searchParams.set('state', stateParam);
        return Response.redirect(cb.toString(), 302);
      }
    }

    // OAuth Token Endpoint (with Persistent Linking & Gemini-safe Grace Windows!)
    if (path === '/oauth/token' && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const grantType = form.get('grant_type') || '';
      const now = Math.floor(Date.now() / 1000);

      if (grantType === 'authorization_code') {
        const code = form.get('code') || '';
        const clientId = form.get('client_id') || '';
        const redirectUri = form.get('redirect_uri') || '';
        const verifier = form.get('code_verifier') || '';

        const rows = [...this.state.storage.sql.exec('SELECT * FROM codes WHERE code = ?', code)];
        if (rows.length === 0) return jsonResp(request, origin, { error: 'invalid_grant' }, 400);
        const row = rows[0];
        this.state.storage.sql.exec('DELETE FROM codes WHERE code = ?', code);

        if (row.expires_at < now || row.client_id !== clientId || row.redirect_uri !== redirectUri) {
          return jsonResp(request, origin, { error: 'invalid_grant' }, 400);
        }
        const computed = await sha256Base64url(verifier);
        if (!constantTimeEqual(computed, row.code_challenge)) {
          return jsonResp(request, origin, { error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
        }

        const accessToken = randomToken(32);
        const refreshToken = randomToken(32);
        this.state.storage.sql.exec(
          `INSERT INTO grants (grant_id, client_id, access_hash, access_expires_at, refresh_hash)
           VALUES (?, ?, ?, ?, ?)`,
          randomToken(16), clientId, await sha256Base64url(accessToken), now + ACCESS_TTL_SEC, await sha256Base64url(refreshToken)
        );
        return jsonResp(request, origin, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: ACCESS_TTL_SEC,
          refresh_token: refreshToken,
          scope: MCP_OAUTH_SCOPE,
        });
      }

      if (grantType === 'refresh_token') {
        const scopeCheck = normalizeWorkerScope(form.has('scope') ? form.get('scope') : null, { allowLegacyAliases: true });
        if (scopeCheck.error) {
          return jsonResp(request, origin, { error: scopeCheck.error, error_description: 'Only scope "mcp" is supported' }, 400);
        }
        const refreshToken = form.get('refresh_token') || '';
        const clientId = form.get('client_id') || '';
        const rh = await sha256Base64url(refreshToken);

        const rows = [
          ...this.state.storage.sql.exec(
            `SELECT * FROM grants WHERE revoked = 0 AND (refresh_hash = ? OR prev_refresh_hash = ?) LIMIT 1`,
            rh, rh
          ),
        ];
        if (rows.length === 0) return jsonResp(request, origin, { error: 'invalid_grant' }, 400);
        const g = rows[0];
        if (clientId && g.client_id !== clientId) {
          return jsonResp(request, origin, { error: 'invalid_grant' }, 400);
        }

        const isPrevRefresh = g.prev_refresh_hash === rh && g.refresh_hash !== rh;
        if (isPrevRefresh) {
          if (g.prev_refresh_until < now || g.prev_refresh_used >= 1) {
            this.state.storage.sql.exec('UPDATE grants SET revoked = 1 WHERE grant_id = ?', g.grant_id);
            return jsonResp(request, origin, { error: 'invalid_grant', error_description: 'Refresh token reuse detected' }, 400);
          }
        }

        const newAccess = randomToken(32);
        const persistentRefresh = String(this.env.PERSISTENT_REFRESH || 'true').toLowerCase() === 'true';
        const nextRefresh = persistentRefresh ? refreshToken : randomToken(32);
        const nextRefreshHash = persistentRefresh ? g.refresh_hash : await sha256Base64url(nextRefresh);

        this.state.storage.sql.exec(
          `UPDATE grants
           SET prev_access_hash = ?,
               prev_access_until = ?,
               access_hash = ?,
               access_expires_at = ?,
               prev_refresh_hash = ?,
               prev_refresh_until = ?,
               prev_refresh_used = ?,
               refresh_hash = ?
           WHERE grant_id = ?`,
          g.access_hash,
          Math.min(g.access_expires_at, now + ACCESS_GRACE_SEC),
          await sha256Base64url(newAccess),
          now + ACCESS_TTL_SEC,
          persistentRefresh ? g.prev_refresh_hash : g.refresh_hash,
          persistentRefresh ? 0 : now + REFRESH_GRACE_SEC,
          isPrevRefresh ? g.prev_refresh_used + 1 : 0,
          nextRefreshHash,
          g.grant_id
        );

        return jsonResp(request, origin, {
          access_token: newAccess,
          token_type: 'Bearer',
          expires_in: ACCESS_TTL_SEC,
          refresh_token: nextRefresh,
          scope: MCP_OAUTH_SCOPE,
        });
      }

      return jsonResp(request, origin, { error: 'unsupported_grant_type' }, 400);
    }

    // Protected MCP Endpoint -> forward directly to native local AgentDock (NO Docker!)
    if (path === '/mcp' || path.startsWith('/mcp/')) {
      const auth = await this._verifyBearerWithClient(request);
      if (!auth.ok) {
        return jsonResp(
          request,
          origin,
          { error: 'unauthorized' },
          401,
          { 'WWW-Authenticate': `Bearer realm="OAuth", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${MCP_OAUTH_SCOPE}"` }
        );
      }
      const sanitizeTools = String(this.env.GEMINI_SANITIZE_SCHEMAS || 'true').toLowerCase() === 'true';
      const upstream = await this._forwardToLocal(request, { sanitizeTools, isGoogleClient: auth.isGoogle });
      const merged = corsHeaders(request, origin);
      for (const [k, v] of upstream.headers.entries()) {
        if (!merged.has(k)) merged.set(k, v);
      }
      return new Response(upstream.body, { status: upstream.status, headers: merged });
    }

    return jsonResp(request, origin, { error: 'Not found' }, 404);
  }
}

export default {
  async fetch(request, env) {
    const id = env.GATEWAY.idFromName('owner-universal-v1');
    return env.GATEWAY.get(id).fetch(request);
  },
};
