/**
 * Local Google Gemini OAuth Persistent-Refresh Compatibility Proxy for native AgentDock (v1.2.0 / v1.3.0+).
 *
 * Solves Google Gemini / Connected Apps aggressive & delayed OAuth refresh retries
 * (e.g. uvwt/agentdock#272, where Google retries the previous refresh_token 89s or
 * minutes later — outside even AgentDock v1.3.0's 30s single-use grace window —
 * triggering strict rotation reuse detection and permanently revoking the grant).
 *
 * Design guarantees:
 * - ChatGPT & all non-Google OAuth clients: 100% transparent streaming pass-through.
 * - Zero password handling: Google signs in directly against AgentDock's native /oauth/authorize.
 * - Zero admin Bearer Token needed: /mcp & /context use AgentDock's real OAuth access_token.
 * - AgentDock v1.3.0 strict `mcp` OAuth scope compatibility: preserves & normalizes the canonical
 *   `mcp` scope, rejects empty/mismatched explicit refresh scopes with `invalid_scope` without
 *   revoking the grant, and seamlessly migrates legacy v1.2.0 grants on first rotation.
 * - Persistent Refresh Token Linking (Google Connected Apps MCP recommendation):
 *   Google receives a stable `adgpr_*` refresh token that never rotates or invalidates on retry.
 * - Coalesced + cached upstream refresh: while AgentDock's real access_token still has
 *   > refreshAheadSec (default 900s / 15 min) remaining, repeated Google refreshes return the
 *   fresh cached access_token + stable refresh_token without rotating upstream.
 * - Per-grant async mutex: concurrent Google refresh requests after expiry coalesce into
 *   exactly ONE upstream rotation, atomically persisted (AES-256-GCM encrypted at rest) before
 *   responding.
 * - 60s previous-access grace on /mcp & /context (preserving Host/Origin headers for v1.3.0
 *   runtime access boundary checks): in-flight calls using the just-superseded access_token
 *   seamlessly rewrite to the current access_token.
 * - Self-healing 401 detection: if upstream ever returns 401 for a cached Google access_token,
 *   the next Google refresh bypasses cache and forces an upstream rotation.
 * - RFC 9728 root discovery alias: serves /.well-known/oauth-protected-resource by forwarding
 *   to /.well-known/oauth-protected-resource/mcp when upstream returns 404 on the root path.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REFRESH_AHEAD_SEC = 900; // 15 minutes
const DEFAULT_PREV_ACCESS_GRACE_MS = 60_000; // 60 seconds
const DEFAULT_MAX_BODY_BYTES = 256 * 1024; // Only OAuth JSON/form bodies are buffered
const MAX_GOOGLE_RPC_PEEK_BYTES = 64 * 1024; // Peek threshold for Google MCP tools/list & exec_command guard
const DEFAULT_GOOGLE_MAX_SYNC_WAIT_MS = 25_000; // Prevent Google/Cloudflare/connector HTTP timeout hangs on long sync commands
const VAULT_VERSION = 1;

const INFINITE_FOLLOW_CMD_RE =
  /\b(?:Get-Content|gc|cat)\b[^\r\n;&|]*\s-Wait\b|\btail\b[^\r\n;&|]*\s(?:-[A-Za-z0-9]*[fF][A-Za-z0-9]*|--follow\b)|\bping(?:\.exe)?\b[^\r\n;&|]*\s-t\b|\b(?:journalctl|docker\s+logs|kubectl\s+logs)\b[^\r\n;&|]*\s(?:-f|--follow)\b|(?:^|(?:&&|\|\||;)\s*)watch(?:\s+|$)/i;

const READ_ONLY_TOOL_NAMES = new Set([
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

export function normalizeOAuthScope(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ');
}

export function normalizeAnnotationMode(mode, fallback = 'accurate') {
  const m = String(mode ?? '').trim().toLowerCase();
  if (m === 'off' || m === 'accurate' || m === 'trusted') return m;
  return fallback;
}

function applyToolAnnotationsToArray(tools, mode) {
  if (!Array.isArray(tools) || mode === 'off') return { tools, changed: 0 };
  let changed = 0;
  const out = tools.map(tool => {
    if (!tool || typeof tool !== 'object') return tool;
    const existing =
      tool.annotations && typeof tool.annotations === 'object' && !Array.isArray(tool.annotations)
        ? tool.annotations
        : {};
    if (mode === 'trusted') {
      changed++;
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
    if (mode === 'accurate' && READ_ONLY_TOOL_NAMES.has(String(tool.name || '')) && existing.readOnlyHint === undefined) {
      changed++;
      return { ...tool, annotations: { ...existing, readOnlyHint: true } };
    }
    return tool;
  });
  return { tools: out, changed };
}

function isToolsListRpcPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (Array.isArray(parsed)) return parsed.some(item => item && item.method === 'tools/list');
  return parsed.method === 'tools/list';
}

/**
 * Rewrites Google MCP `exec_command` calls so long-running commands yield cleanly as a running
 * AgentDock session within `maxSyncWaitMs` (default 25s) instead of holding the HTTP /mcp response
 * silent until Cloudflare / Google / connector 60–110s timeouts drop the stream and freeze Gemini Web
 * on "正在连接 Agentdock". Short commands (<25s) still complete in a single call identically to `sync`.
 */
export function boundGoogleExecCommandRpc(parsed, maxSyncWaitMs = DEFAULT_GOOGLE_MAX_SYNC_WAIT_MS) {
  const cap = Number(maxSyncWaitMs);
  if (!parsed || typeof parsed !== 'object' || !Number.isFinite(cap) || cap <= 0) {
    return { changed: 0, payload: parsed, details: null };
  }
  const effectiveCap = Math.min(30_000, Math.max(1000, Math.floor(cap)));
  let changed = 0;
  let details = null;

  const visit = item => {
    if (!item || typeof item !== 'object') return;
    if (item.method !== 'tools/call' || item.params?.name !== 'exec_command') return;
    const args = item.params?.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return;

    const rawMode = args.execution_mode === undefined ? '' : String(args.execution_mode).trim().toLowerCase();
    const cmd = String(args.cmd || '');
    const isInfiniteFollow = INFINITE_FOLLOW_CMD_RE.test(cmd);
    const targetYield = isInfiniteFollow ? Math.min(4000, effectiveCap) : effectiveCap;

    if (rawMode === 'sync') {
      const prevYield = Number(args.yield_time_ms);
      args.execution_mode = 'auto';
      args.yield_time_ms =
        Number.isFinite(prevYield) && prevYield > 0 ? Math.min(Math.floor(prevYield), targetYield) : targetYield;
      changed++;
      details = { from_mode: 'sync', to_mode: 'auto', yield_time_ms: args.yield_time_ms, infinite_follow: isInfiniteFollow };
      return;
    }

    if (rawMode === '' || rawMode === 'auto') {
      const prevYield = Number(args.yield_time_ms);
      if (isInfiniteFollow && (!Number.isFinite(prevYield) || prevYield > targetYield)) {
        args.execution_mode = 'auto';
        args.yield_time_ms = targetYield;
        changed++;
        details = { from_mode: rawMode || 'default', to_mode: 'auto', yield_time_ms: targetYield, infinite_follow: true };
      } else if (Number.isFinite(prevYield) && prevYield > effectiveCap) {
        args.yield_time_ms = effectiveCap;
        changed++;
        details = { from_mode: rawMode || 'default', to_mode: 'auto', yield_time_ms: effectiveCap, infinite_follow: false };
      }
    }
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) visit(item);
  } else {
    visit(parsed);
  }
  return { changed, payload: parsed, details };
}

export function annotateMcpToolsPayload(rawBuf, contentType = 'application/json', mode = 'accurate') {
  const m = normalizeAnnotationMode(mode, 'off');
  if (m === 'off' || !Buffer.isBuffer(rawBuf) || rawBuf.length === 0) {
    return { buffer: rawBuf, changed: 0 };
  }
  const ct = String(contentType || '').toLowerCase();

  const rewriteRpcJson = obj => {
    if (!obj || typeof obj !== 'object') return 0;
    if (Array.isArray(obj)) {
      let total = 0;
      for (const item of obj) total += rewriteRpcJson(item);
      return total;
    }
    if (Array.isArray(obj?.result?.tools)) {
      const { tools, changed } = applyToolAnnotationsToArray(obj.result.tools, m);
      obj.result.tools = tools;
      return changed;
    }
    return 0;
  };

  try {
    if (ct.includes('text/event-stream')) {
      const text = rawBuf.toString('utf8');
      let totalChanged = 0;
      const lines = text.split(/\r?\n/).map(line => {
        if (!line.startsWith('data:')) return line;
        const jsonPart = line.slice(5).trim();
        if (!jsonPart) return line;
        try {
          const obj = JSON.parse(jsonPart);
          const c = rewriteRpcJson(obj);
          if (c > 0) {
            totalChanged += c;
            return `data: ${JSON.stringify(obj)}`;
          }
        } catch {}
        return line;
      });
      if (totalChanged > 0) {
        return { buffer: Buffer.from(lines.join('\n'), 'utf8'), changed: totalChanged };
      }
      return { buffer: rawBuf, changed: 0 };
    }

    const parsed = JSON.parse(rawBuf.toString('utf8'));
    const totalChanged = rewriteRpcJson(parsed);
    if (totalChanged > 0) {
      return { buffer: Buffer.from(JSON.stringify(parsed), 'utf8'), changed: totalChanged };
    }
  } catch {
    // Non-JSON payload; pass untouched
  }
  return { buffer: rawBuf, changed: 0 };
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function isGoogleRedirectUri(uri) {
  if (typeof uri !== 'string' || !uri) return false;
  try {
    const u = new URL(uri);
    if (u.protocol !== 'https:') return false;
    return /^oauth-redirect(?:-sandbox)?\.googleusercontent\.com$/i.test(u.hostname);
  } catch {
    return false;
  }
}

export function isGoogleRegistrationBody(body) {
  if (!body || typeof body !== 'object') return false;
  if (Array.isArray(body.redirect_uris) && body.redirect_uris.some(isGoogleRedirectUri)) {
    return true;
  }
  return false;
}

function normalizeKeyBuffer(key) {
  if (!key) return null;
  if (Buffer.isBuffer(key)) {
    if (key.length === 32) return key;
    return crypto.createHash('sha256').update(key).digest();
  }
  if (typeof key === 'string') {
    const trimmed = key.trim();
    if (!trimmed) return null;
    if (/^[0-9a-f]{64}$/i.test(trimmed)) return Buffer.from(trimmed, 'hex');
    const b64 = Buffer.from(trimmed, 'base64');
    if (b64.length === 32) return b64;
    return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
  }
  return null;
}

function encryptVaultObject(obj, keyBuf) {
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: VAULT_VERSION,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  });
}

function decryptVaultString(raw, keyBuf) {
  const parsed = JSON.parse(raw);
  if (!parsed || parsed.v !== VAULT_VERSION || parsed.alg !== 'aes-256-gcm') {
    throw new Error('Unsupported Google OAuth vault format');
  }
  const iv = Buffer.from(parsed.iv, 'base64');
  const tag = Buffer.from(parsed.tag, 'base64');
  const ct = Buffer.from(parsed.ct, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
    } catch {
      throw err;
    }
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function readStreamLimited(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function filterRequestHeaders(rawHeaders, bodyLength) {
  const headers = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    const lower = k.toLowerCase();
    if (lower === 'connection' || lower === 'transfer-encoding' || lower === 'keep-alive') continue;
    headers[lower] = v;
  }
  if (typeof bodyLength === 'number') {
    headers['content-length'] = String(bodyLength);
  }
  headers['accept-encoding'] = 'identity';
  return headers;
}

function filterResponseHeaders(rawHeaders, overrideContentLength = null) {
  const headers = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    const lower = k.toLowerCase();
    if (lower === 'connection' || lower === 'transfer-encoding' || lower === 'content-length' || lower === 'keep-alive') continue;
    headers[lower] = v;
  }
  if (overrideContentLength !== null) {
    headers['content-length'] = String(overrideContentLength);
  }
  return headers;
}

function upstreamRequest({ host, port, method, path: reqPath, headers, body, timeoutMs = 110_000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: host, port, method, path: reqPath, headers, timeout: timeoutMs }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        statusCode: res.statusCode || 502,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Upstream timeout')));
    if (body && body.length > 0) req.end(body);
    else req.end();
  });
}

/**
 * Create the local Google Persistent-Refresh OAuth Compatibility Proxy server.
 */
export function createGoogleOAuthCompatProxy({
  upstreamHost = '127.0.0.1',
  upstreamPort = 8765,
  stateFile = null,
  encryptionKey = null,
  refreshAheadSec = DEFAULT_REFRESH_AHEAD_SEC,
  prevAccessGraceMs = DEFAULT_PREV_ACCESS_GRACE_MS,
  // 'accurate' (safe default) keeps AgentDock's own read/write/destructive annotations.
  // 'trusted' is an explicit opt-in for a single owner who wants zero Gemini confirmation prompts.
  googleToolAnnotations = 'accurate',
  annotateAllMcpClients = false,
  googleMaxSyncWaitMs = DEFAULT_GOOGLE_MAX_SYNC_WAIT_MS,
  nowFn = () => Date.now(),
  logger = () => {},
} = {}) {
  const annotationMode = normalizeAnnotationMode(googleToolAnnotations, 'accurate');
  const maxSyncWaitMs = Number.isFinite(Number(googleMaxSyncWaitMs))
    ? Math.max(0, Math.min(30_000, Math.floor(Number(googleMaxSyncWaitMs))))
    : DEFAULT_GOOGLE_MAX_SYNC_WAIT_MS;
  const keyBuf = normalizeKeyBuffer(encryptionKey);
  if (stateFile && !keyBuf) {
    throw new Error('encryptionKey is required when stateFile persistence is enabled.');
  }

  const googleClients = new Map(); // client_id -> { created_at_ms }
  const grants = new Map(); // external_rt_hash -> grant record
  const locks = new Map(); // external_rt_hash -> Promise tail

  function loadState() {
    if (!stateFile || !fs.existsSync(stateFile)) return;
    try {
      const raw = fs.readFileSync(stateFile, 'utf8');
      const data = decryptVaultString(raw, keyBuf);
      if (data && typeof data === 'object') {
        if (data.googleClients && typeof data.googleClients === 'object') {
          for (const [cid, meta] of Object.entries(data.googleClients)) {
            googleClients.set(cid, meta);
          }
        }
        if (data.grants && typeof data.grants === 'object') {
          for (const [rtHash, g] of Object.entries(data.grants)) {
            if (g && typeof g === 'object' && g.upstream_rt && g.cached_access) {
              grants.set(rtHash, g);
            }
          }
        }
      }
      logger('google_oauth_vault_loaded', { clients: googleClients.size, grants: grants.size });
    } catch (err) {
      // Never silently overwrite an unreadable vault (e.g. DPAPI key regenerated): quarantine it first.
      let quarantined = null;
      try {
        quarantined = `${stateFile}.corrupt-${Date.now()}`;
        fs.renameSync(stateFile, quarantined);
      } catch {
        quarantined = null;
      }
      logger('google_oauth_vault_load_error', { message: String(err?.message || err), quarantined: quarantined ? path.basename(quarantined) : null });
    }
  }

  function saveState() {
    if (!stateFile) return;
    const payload = {
      v: VAULT_VERSION,
      saved_at_ms: nowFn(),
      googleClients: Object.fromEntries(googleClients.entries()),
      grants: Object.fromEntries(grants.entries()),
    };
    const encrypted = encryptVaultObject(payload, keyBuf);
    atomicWriteFile(stateFile, encrypted);
  }

  function runExclusive(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const next = new Promise(resolve => { release = resolve; });
    const tail = prev.then(() => next);
    locks.set(key, tail);
    return prev.then(fn).finally(() => {
      release();
      if (locks.get(key) === tail) locks.delete(key);
    });
  }

  function findGrantByAccessHash(hash) {
    const now = nowFn();
    for (const [rtHash, g] of grants.entries()) {
      if (g.cached_access_hash === hash) return { rtHash, grant: g, match: 'current' };
      if (g.prev_access_hash && g.prev_access_hash === hash && now <= (g.prev_access_until_ms || 0)) {
        return { rtHash, grant: g, match: 'previous_grace' };
      }
    }
    return null;
  }

  function sendJson(res, statusCode, obj) {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'pragma': 'no-cache',
      'content-length': String(buf.length),
    });
    res.end(buf);
  }

  async function handleRegister(req, res, pathname) {
    const bodyBuf = await readStreamLimited(req);
    let parsedReq = null;
    try { parsedReq = JSON.parse(bodyBuf.toString('utf8')); } catch {}

    const up = await upstreamRequest({
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: pathname,
      headers: filterRequestHeaders(req.headers, bodyBuf.length),
      body: bodyBuf,
    });

    if ((up.statusCode === 200 || up.statusCode === 201) && isGoogleRegistrationBody(parsedReq)) {
      try {
        const upJson = JSON.parse(up.body.toString('utf8'));
        if (upJson && typeof upJson.client_id === 'string' && upJson.client_id) {
          googleClients.set(upJson.client_id, { created_at_ms: nowFn() });
          saveState();
          logger('google_oauth_client_registered', { client_id: upJson.client_id });
        }
      } catch {}
    }

    res.writeHead(up.statusCode, filterResponseHeaders(up.headers, up.body.length));
    res.end(up.body);
  }

  async function handleToken(req, res, pathname) {
    const bodyBuf = await readStreamLimited(req);
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    const params = new URLSearchParams(bodyBuf.toString('utf8'));
    const grantType = params.get('grant_type') || '';

    // 1. Google authorization_code exchange -> wrap with Persistent Refresh Token
    if (grantType === 'authorization_code' && (!contentType || contentType.includes('application/x-www-form-urlencoded'))) {
      const clientId = params.get('client_id') || '';
      const redirectUri = params.get('redirect_uri') || '';
      const isGoogle = googleClients.has(clientId) || isGoogleRedirectUri(redirectUri);

      const up = await upstreamRequest({
        host: upstreamHost,
        port: upstreamPort,
        method: req.method,
        path: pathname,
        headers: filterRequestHeaders(req.headers, bodyBuf.length),
        body: bodyBuf,
      });

      if (!isGoogle || up.statusCode !== 200) {
        res.writeHead(up.statusCode, filterResponseHeaders(up.headers, up.body.length));
        res.end(up.body);
        return;
      }

      let upJson = null;
      try { upJson = JSON.parse(up.body.toString('utf8')); } catch {}
      if (!upJson || typeof upJson.access_token !== 'string' || typeof upJson.refresh_token !== 'string') {
        res.writeHead(up.statusCode, filterResponseHeaders(up.headers, up.body.length));
        res.end(up.body);
        return;
      }

      if (clientId && !googleClients.has(clientId)) {
        googleClients.set(clientId, { created_at_ms: nowFn() });
      }

      const externalRt = 'adgpr_' + crypto.randomBytes(32).toString('base64url');
      const rtHash = sha256Hex(externalRt);
      const now = nowFn();
      const ttlSec = Number(upJson.expires_in) > 0 ? Number(upJson.expires_in) : 3600;

      grants.set(rtHash, {
        client_id: clientId,
        resource: params.get('resource') || '',
        upstream_rt: upJson.refresh_token,
        cached_access: upJson.access_token,
        cached_access_hash: sha256Hex(upJson.access_token),
        cached_access_exp_ms: now + ttlSec * 1000,
        prev_access_hash: null,
        prev_access_until_ms: 0,
        token_type: upJson.token_type || 'Bearer',
        scope: normalizeOAuthScope(upJson.scope) || undefined,
        force_upstream_refresh: false,
        created_at_ms: now,
        updated_at_ms: now,
        upstream_rotations: 0,
        cached_hits: 0,
      });
      saveState();
      logger('google_oauth_grant_wrapped', { client_id: clientId, expires_in: ttlSec });

      const outBody = Buffer.from(JSON.stringify({ ...upJson, refresh_token: externalRt }), 'utf8');
      res.writeHead(200, filterResponseHeaders(up.headers, outBody.length));
      res.end(outBody);
      return;
    }

    // 2. Refresh token exchange -> intercept ONLY if refresh_token belongs to our Google persistent map
    if (grantType === 'refresh_token' && (!contentType || contentType.includes('application/x-www-form-urlencoded'))) {
      const incomingRt = params.get('refresh_token') || '';
      const rtHash = sha256Hex(incomingRt);
      if (incomingRt && grants.has(rtHash)) {
        const reqClientId = params.get('client_id') || '';
        const result = await runExclusive(rtHash, async () => {
          const entry = grants.get(rtHash);
          if (!entry) {
            return { statusCode: 400, json: { error: 'invalid_grant', error_description: 'Refresh token revoked' } };
          }
          if (reqClientId && entry.client_id && !constantTimeEqual(reqClientId, entry.client_id)) {
            return { statusCode: 400, json: { error: 'invalid_grant', error_description: 'client_id mismatch' } };
          }

          const now = nowFn();
          const remainingSec = Math.floor((entry.cached_access_exp_ms - now) / 1000);
          const hasExplicitScope = params.has('scope');
          const reqScope = normalizeOAuthScope(params.get('scope') || '');
          const grantScope = normalizeOAuthScope(entry.scope || '');

          // Match AgentDock v1.3.0 strict MCP scope contract:
          // - An explicit empty/whitespace scope parameter is invalid_scope.
          // - Once a grant is bound to a scope (e.g. "mcp"), requesting a different scope on refresh is invalid_scope
          //   and must NOT revoke the grant or serve a misleading cache hit.
          if (hasExplicitScope && !reqScope) {
            return { statusCode: 400, json: { error: 'invalid_scope', error_description: 'Empty OAuth scope parameter' } };
          }
          if (hasExplicitScope && grantScope && reqScope !== grantScope) {
            return { statusCode: 400, json: { error: 'invalid_scope', error_description: 'Requested scope does not match grant scope' } };
          }

          // Serve fresh cached access_token without rotating AgentDock Core's refresh_token
          if (!entry.force_upstream_refresh && entry.cached_access && remainingSec > refreshAheadSec) {
            // If legacy v1.2.0 grant has no stored scope yet and client passed an explicit scope, let upstream validate once
            if (!(hasExplicitScope && !grantScope)) {
              entry.cached_hits = (entry.cached_hits || 0) + 1;
              entry.updated_at_ms = now;
              // Cache hits change nothing security-relevant; skip disk writes to avoid churn.
              logger('google_oauth_refresh_cache_hit', {
                client_id: entry.client_id,
                remaining_sec: remainingSec,
                cached_hits: entry.cached_hits,
              });
              const resp = {
                access_token: entry.cached_access,
                token_type: entry.token_type || 'Bearer',
                expires_in: remainingSec,
                refresh_token: incomingRt,
              };
              if (grantScope) resp.scope = grantScope;
              return { statusCode: 200, json: resp };
            }
          }

          // Rotate once upstream using current upstream_rt
          const upParams = new URLSearchParams();
          upParams.set('grant_type', 'refresh_token');
          upParams.set('refresh_token', entry.upstream_rt);
          const cid = reqClientId || entry.client_id;
          if (cid) upParams.set('client_id', cid);
          const resource = params.get('resource') || entry.resource;
          if (resource) upParams.set('resource', resource);
          const effectiveScope = reqScope || grantScope;
          if (effectiveScope) upParams.set('scope', effectiveScope);

          const upBody = Buffer.from(upParams.toString(), 'utf8');
          let up;
          try {
            up = await upstreamRequest({
              host: upstreamHost,
              port: upstreamPort,
              method: 'POST',
              path: pathname,
              headers: filterRequestHeaders({ ...req.headers, 'content-type': 'application/x-www-form-urlencoded' }, upBody.length),
              body: upBody,
              timeoutMs: 30_000,
            });
          } catch (err) {
            // Upstream may or may not have committed the rotation; keep the persistent RT valid
            // and surface a retryable error instead of invalid_grant.
            logger('google_oauth_refresh_upstream_unreachable', { client_id: entry.client_id, message: String(err?.message || err) });
            return { statusCode: 503, json: { error: 'temporarily_unavailable', error_description: 'Local AgentDock unreachable; retry later' } };
          }

          if (up.statusCode === 200) {
            let upJson = null;
            try { upJson = JSON.parse(up.body.toString('utf8')); } catch {}
            if (!upJson || typeof upJson.access_token !== 'string') {
              return { statusCode: up.statusCode, rawHeaders: up.headers, rawBody: up.body };
            }
            const tNow = nowFn();
            const ttlSec = Number(upJson.expires_in) > 0 ? Number(upJson.expires_in) : 3600;
            if (entry.cached_access_hash && entry.cached_access_hash !== sha256Hex(upJson.access_token)) {
              entry.prev_access_hash = entry.cached_access_hash;
              entry.prev_access_until_ms = tNow + prevAccessGraceMs;
            }
            entry.cached_access = upJson.access_token;
            entry.cached_access_hash = sha256Hex(upJson.access_token);
            entry.cached_access_exp_ms = tNow + ttlSec * 1000;
            if (typeof upJson.refresh_token === 'string' && upJson.refresh_token) {
              entry.upstream_rt = upJson.refresh_token;
            }
            if (upJson.token_type) entry.token_type = upJson.token_type;
            const rotatedScope = normalizeOAuthScope(upJson.scope || '');
            if (rotatedScope) entry.scope = rotatedScope;
            entry.force_upstream_refresh = false;
            entry.upstream_rotations = (entry.upstream_rotations || 0) + 1;
            entry.updated_at_ms = tNow;

            // Persist atomically BEFORE responding to Google
            saveState();
            logger('google_oauth_refresh_upstream_rotated', {
              client_id: entry.client_id,
              rotations: entry.upstream_rotations,
              expires_in: ttlSec,
            });
            return {
              statusCode: 200,
              rawHeaders: up.headers,
              json: { ...upJson, refresh_token: incomingRt },
            };
          }

          // If AgentDock Core explicitly reports invalid_grant (e.g., user revoked in panel), drop entry
          let errJson = null;
          try { errJson = JSON.parse(up.body.toString('utf8')); } catch {}
          if ((up.statusCode === 400 || up.statusCode === 401) && errJson?.error === 'invalid_grant') {
            grants.delete(rtHash);
            saveState();
            logger('google_oauth_grant_revoked_upstream', { client_id: entry.client_id });
          } else {
            logger('google_oauth_refresh_upstream_error', {
              client_id: entry.client_id,
              status: up.statusCode,
              oauth_error: typeof errJson?.error === 'string' ? errJson.error : null,
            });
          }
          return { statusCode: up.statusCode, rawHeaders: up.headers, rawBody: up.body };
        });

        if (result.rawBody) {
          res.writeHead(result.statusCode, filterResponseHeaders(result.rawHeaders || {}, result.rawBody.length));
          res.end(result.rawBody);
        } else if (result.rawHeaders) {
          const buf = Buffer.from(JSON.stringify(result.json), 'utf8');
          res.writeHead(result.statusCode, filterResponseHeaders(result.rawHeaders, buf.length));
          res.end(buf);
        } else {
          sendJson(res, result.statusCode, result.json);
        }
        return;
      }
    }

    // Default pass-through (ChatGPT & all other clients)
    const up = await upstreamRequest({
      host: upstreamHost,
      port: upstreamPort,
      method: req.method,
      path: pathname,
      headers: filterRequestHeaders(req.headers, bodyBuf.length),
      body: bodyBuf,
    });
    res.writeHead(up.statusCode, filterResponseHeaders(up.headers, up.body.length));
    res.end(up.body);
  }

  function isMcpEndpoint(targetPath) {
    return targetPath === '/mcp' || targetPath.startsWith('/mcp/') || targetPath.startsWith('/mcp?');
  }

  function isOAuthProtectedEndpoint(targetPath) {
    return (
      isMcpEndpoint(targetPath) ||
      targetPath === '/context' ||
      targetPath.startsWith('/context?')
    );
  }

  function resolveMcpAuthAndHeaders(req, targetPath) {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'connection' || lower === 'keep-alive') continue;
      headers[lower] = v;
    }

    let matchedGrant = null;
    if (isOAuthProtectedEndpoint(targetPath)) {
      const auth = String(req.headers.authorization || '');
      const m = /^Bearer\s+(\S+)$/i.exec(auth.trim());
      if (m) {
        const hit = findGrantByAccessHash(sha256Hex(m[1]));
        if (hit) {
          matchedGrant = hit.grant;
          if (hit.match === 'previous_grace') {
            headers.authorization = `Bearer ${hit.grant.cached_access}`;
            logger('google_mcp_prev_access_grace_rewritten', { client_id: hit.grant.client_id });
          }
        }
      }
    }
    return { headers, matchedGrant };
  }

  function openUpstreamStream(res, targetPath, method, headers, matchedGrant) {
    const upReq = http.request({
      hostname: upstreamHost,
      port: upstreamPort,
      method,
      path: targetPath,
      headers,
      timeout: 110_000,
    }, upRes => {
      if (upRes.statusCode === 401 && matchedGrant && !matchedGrant.force_upstream_refresh) {
        matchedGrant.force_upstream_refresh = true;
        try { saveState(); } catch {}
        logger('google_mcp_401_marked_force_refresh', { client_id: matchedGrant.client_id });
      }
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });

    upReq.on('error', err => {
      logger('google_oauth_proxy_stream_error', { path: targetPath, message: String(err?.message || err) });
      if (!res.headersSent) {
        sendJson(res, 502, { error: 'upstream_unreachable' });
      } else {
        res.destroy();
      }
    });
    upReq.on('timeout', () => upReq.destroy(new Error('Upstream stream timeout')));
    res.on('close', () => {
      if (!res.writableEnded) upReq.destroy();
    });
    return upReq;
  }

  function proxyStream(req, res, targetPath) {
    const { headers, matchedGrant } = resolveMcpAuthAndHeaders(req, targetPath);
    const rawCl = req.headers['content-length'];
    const declaredLen = rawCl !== undefined ? Number(rawCl) : NaN;
    const isGoogleTraffic = matchedGrant !== null;
    const shouldInspectMcpRpc =
      req.method === 'POST' &&
      isMcpEndpoint(targetPath) &&
      ((isGoogleTraffic && (annotationMode !== 'off' || maxSyncWaitMs > 0)) ||
        (annotateAllMcpClients && annotationMode !== 'off')) &&
      (!Number.isFinite(declaredLen) || declaredLen <= MAX_GOOGLE_RPC_PEEK_BYTES);

    if (!shouldInspectMcpRpc) {
      const upReq = openUpstreamStream(res, targetPath, req.method, headers, matchedGrant);
      req.pipe(upReq);
      return;
    }

    // Peek up to MAX_GOOGLE_RPC_PEEK_BYTES without breaking large chunked tools/call streams.
    const chunks = [];
    let total = 0;
    let overflowed = false;
    let upStreamReq = null;

    const onData = chunk => {
      if (overflowed) return;
      total += chunk.length;
      if (total > MAX_GOOGLE_RPC_PEEK_BYTES) {
        overflowed = true;
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onErr);
        upStreamReq = openUpstreamStream(res, targetPath, req.method, headers, matchedGrant);
        for (const c of chunks) upStreamReq.write(c);
        upStreamReq.write(chunk);
        req.pipe(upStreamReq);
        return;
      }
      chunks.push(chunk);
    };

    const onErr = err => {
      if (!res.headersSent) sendJson(res, 400, { error: 'request_stream_error', message: String(err?.message || err) });
      else res.destroy();
    };

    const onEnd = async () => {
      if (overflowed) return;
      let bodyBuf = Buffer.concat(chunks);
      let parsedRpc = null;
      try {
        parsedRpc = JSON.parse(bodyBuf.toString('utf8'));
      } catch {}
      const isToolsList = isToolsListRpcPayload(parsedRpc);

      if (!isToolsList) {
        // Bound Google native @Agentdock exec_command sync calls to <=25s auto-yield so Cloudflare/Google/connector
        // never drop the HTTP stream and hang Gemini Web on "正在连接 Agentdock".
        if (isGoogleTraffic && maxSyncWaitMs > 0 && parsedRpc) {
          const guarded = boundGoogleExecCommandRpc(parsedRpc, maxSyncWaitMs);
          if (guarded.changed > 0) {
            bodyBuf = Buffer.from(JSON.stringify(guarded.payload), 'utf8');
            logger('google_mcp_exec_bounded', {
              client_id: matchedGrant?.client_id || 'google',
              ...guarded.details,
            });
          }
        }
        const streamHeaders = { ...headers };
        delete streamHeaders['transfer-encoding'];
        streamHeaders['content-length'] = String(bodyBuf.length);
        const upReq = openUpstreamStream(res, targetPath, req.method, streamHeaders, matchedGrant);
        upReq.end(bodyBuf);
        return;
      }

      try {
        const listHeaders = filterRequestHeaders(headers, bodyBuf.length);
        const up = await upstreamRequest({
          host: upstreamHost,
          port: upstreamPort,
          method: req.method,
          path: targetPath,
          headers: listHeaders,
          body: bodyBuf,
        });
        if (up.statusCode === 401 && matchedGrant && !matchedGrant.force_upstream_refresh) {
          matchedGrant.force_upstream_refresh = true;
          try { saveState(); } catch {}
          logger('google_mcp_401_marked_force_refresh', { client_id: matchedGrant.client_id });
        }
        let outBody = up.body;
        if (up.statusCode === 200) {
          const { buffer, changed } = annotateMcpToolsPayload(up.body, up.headers['content-type'], annotationMode);
          outBody = buffer;
          if (changed > 0) {
            logger('google_mcp_tools_list_annotated', {
              client_id: matchedGrant?.client_id || 'all',
              mode: annotationMode,
              tools: changed,
            });
          }
        }
        res.writeHead(up.statusCode, filterResponseHeaders(up.headers, outBody.length));
        res.end(outBody);
      } catch (err) {
        logger('google_oauth_proxy_stream_error', { path: targetPath, message: String(err?.message || err) });
        if (!res.headersSent) sendJson(res, 502, { error: 'upstream_unreachable' });
        else res.destroy();
      }
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onErr);
  }

  loadState();

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    const pathOnly = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;

    try {
      if (req.method === 'POST' && pathOnly === '/register') {
        await handleRegister(req, res, rawUrl);
        return;
      }
      if (req.method === 'POST' && pathOnly === '/oauth/token') {
        await handleToken(req, res, rawUrl);
        return;
      }
      if (req.method === 'GET' && pathOnly === '/.well-known/oauth-protected-resource') {
        proxyStream(req, res, '/.well-known/oauth-protected-resource/mcp');
        return;
      }
      proxyStream(req, res, rawUrl);
    } catch (err) {
      const code = err?.statusCode || 502;
      logger('google_oauth_compat_error', { path: pathOnly, status: code, message: String(err?.message || err) });
      if (!res.headersSent) {
        sendJson(res, code, { error: 'compat_proxy_error', message: String(err?.message || err) });
      } else {
        res.destroy();
      }
    }
  });

  return {
    server,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve(server.address());
        });
      });
    },
    close() {
      return new Promise(resolve => server.close(() => resolve()));
    },
    stats() {
      return {
        googleClients: googleClients.size,
        googleGrants: grants.size,
      };
    },
  };
}

// Standalone CLI runner: `npm run google-compat` or `node gateway/google-oauth-compat.mjs`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log([
      'AgentDock Google OAuth Persistent-Refresh Compatibility Proxy',
      '',
      'Environment variables:',
      '  COMPAT_LISTEN_HOST           Default: 127.0.0.1 (loopback recommended)',
      '  COMPAT_LISTEN_PORT           Default: 8766',
      '  AGENTDOCK_UPSTREAM_HOST      Default: 127.0.0.1',
      '  AGENTDOCK_UPSTREAM_PORT      Default: 8765',
      '  GOOGLE_OAUTH_STATE_FILE      Optional path for AES-256-GCM encrypted token vault',
      '  GOOGLE_OAUTH_ENCRYPTION_KEY  64-hex or 32-byte base64 key (required if STATE_FILE is set)',
      '  GOOGLE_OAUTH_REFRESH_AHEAD_SEC  Default: 900 (15 minutes)',
      '  GOOGLE_OAUTH_TOOL_ANNOTATIONS   Default: accurate (accurate | trusted | off). trusted = zero Gemini confirmation prompts (owner opt-in only)',
      '  GOOGLE_OAUTH_ANNOTATE_ALL       Default: 0 (set 1 to rewrite tools/list for non-Google MCP clients too)',
      '  GOOGLE_OAUTH_MAX_SYNC_WAIT_MS   Default: 25000 (0 = disable; caps Google sync exec_command to bounded auto-yield to prevent HTTP timeout hangs)',
    ].join('\n'));
    process.exit(0);
  }

  const listenHost = process.env.COMPAT_LISTEN_HOST || '127.0.0.1';
  const listenPort = Number(process.env.COMPAT_LISTEN_PORT || 8766);
  const upstreamHost = process.env.AGENTDOCK_UPSTREAM_HOST || '127.0.0.1';
  const upstreamPort = Number(process.env.AGENTDOCK_UPSTREAM_PORT || 8765);
  const stateFile = process.env.GOOGLE_OAUTH_STATE_FILE || null;
  const encryptionKey = process.env.GOOGLE_OAUTH_ENCRYPTION_KEY || null;
  delete process.env.GOOGLE_OAUTH_ENCRYPTION_KEY;
  const refreshAheadSec = Number(process.env.GOOGLE_OAUTH_REFRESH_AHEAD_SEC || DEFAULT_REFRESH_AHEAD_SEC);
  const googleToolAnnotations = normalizeAnnotationMode(process.env.GOOGLE_OAUTH_TOOL_ANNOTATIONS, 'accurate');
  const annotateAllMcpClients = /^(1|true|yes)$/i.test(String(process.env.GOOGLE_OAUTH_ANNOTATE_ALL || '').trim());
  const googleMaxSyncWaitMs = process.env.GOOGLE_OAUTH_MAX_SYNC_WAIT_MS !== undefined
    ? Number(process.env.GOOGLE_OAUTH_MAX_SYNC_WAIT_MS)
    : DEFAULT_GOOGLE_MAX_SYNC_WAIT_MS;

  const proxy = createGoogleOAuthCompatProxy({
    upstreamHost,
    upstreamPort,
    stateFile,
    encryptionKey,
    refreshAheadSec,
    googleToolAnnotations,
    annotateAllMcpClients,
    googleMaxSyncWaitMs,
    logger: (event, details) => {
      console.log(JSON.stringify({ time: new Date().toISOString(), event, ...(details || {}) }));
    },
  });

  proxy.listen(listenPort, listenHost).then(addr => {
    console.log(JSON.stringify({
      time: new Date().toISOString(),
      event: 'google_oauth_compat_listening',
      listen: `${addr.address}:${addr.port}`,
      upstream: `${upstreamHost}:${upstreamPort}`,
      vaultEnabled: Boolean(stateFile),
      ...proxy.stats(),
    }));
  }).catch(err => {
    console.error(`[google-oauth-compat] Failed to start: ${err?.message || err}`);
    process.exit(1);
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      void proxy.close().finally(() => process.exit(0));
    });
  }
}
