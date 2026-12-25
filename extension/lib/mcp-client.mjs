/**
 * Zero-dependency MCP Streamable HTTP (JSON-RPC 2.0) client for native AgentDock.
 * Works identically in Node.js 20+ and Chrome Manifest V3 Service Workers.
 */

export const MCP_PROTOCOL_VERSION = '2025-03-26';

export function parseMcpResponseBody(text, contentType = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;

  if (contentType.toLowerCase().includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const dataLines = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (payload && payload !== '[DONE]') {
          dataLines.push(payload);
        }
      }
    }
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(dataLines[i]);
      } catch {
        // Try earlier data payload
      }
    }
    throw new Error('Failed to parse SSE JSON-RPC payload from MCP server.');
  }

  return JSON.parse(trimmed);
}

export function deriveHealthzUrl(mcpUrl) {
  const u = new URL(mcpUrl);
  u.pathname = '/healthz';
  u.search = '';
  u.hash = '';
  return u.toString();
}

export function formatMcpCallResult(result, maxChars = 16000) {
  if (!result || typeof result !== 'object') {
    return String(result ?? '');
  }
  const parts = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item.type === 'image') {
        parts.push(`[image: ${item.mimeType || 'image/*'}, ${item.data ? `${item.data.length} base64 chars` : 'empty'}]`);
      } else if (item.type === 'resource') {
        parts.push(JSON.stringify(item.resource ?? item, null, 2));
      } else {
        parts.push(JSON.stringify(item));
      }
    }
  } else if (result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  } else {
    parts.push(JSON.stringify(result, null, 2));
  }

  let combined = parts.join('\n').trim();
  if (result.isError) {
    combined = `[TOOL ERROR]\n${combined}`;
  }
  if (combined.length > maxChars) {
    const head = combined.slice(0, Math.floor(maxChars * 0.75));
    const tail = combined.slice(-Math.floor(maxChars * 0.2));
    combined = `${head}\n\n... [truncated ${combined.length - head.length - tail.length} chars] ...\n\n${tail}`;
  }
  return combined;
}

export class AgentDockMcpClient {
  constructor({ url = 'http://127.0.0.1:8765/mcp', token = '', fetchImpl = null } = {}) {
    this.url = url;
    this.token = token;
    // Never invoke bare globalThis.fetch as a method on `this` (throws Illegal invocation in Chrome WorkerGlobalScope).
    this.fetch = fetchImpl
      ? (...args) => fetchImpl(...args)
      : (...args) => globalThis.fetch(...args);
    this.sessionId = null;
    this.nextId = 1;
    this.initialized = false;
    this._initPromise = null;
  }

  _headers(extra = {}) {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      ...extra,
    };
    if (this.token) {
      h.Authorization = `Bearer ${this.token}`;
    }
    if (this.sessionId) {
      h['Mcp-Session-Id'] = this.sessionId;
    }
    return h;
  }

  async _fetchWithLoopbackFallback(targetUrl, init) {
    try {
      return await this.fetch(targetUrl, init);
    } catch (err) {
      // On many Linux distributions `localhost` resolves to IPv6 `[::1]` first while
      // native AgentDock binds IPv4 `127.0.0.1:8765`. Transparently fall back to 127.0.0.1.
      try {
        const u = new URL(targetUrl);
        if (u.hostname === 'localhost') {
          u.hostname = '127.0.0.1';
          const res = await this.fetch(u.toString(), init);
          const base = new URL(this.url);
          if (base.hostname === 'localhost') {
            base.hostname = '127.0.0.1';
            this.url = base.toString();
          }
          return res;
        }
      } catch {}
      throw err;
    }
  }

  async healthz() {
    const res = await this._fetchWithLoopbackFallback(deriveHealthzUrl(this.url), { method: 'GET' });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok) {
      throw new Error(`Health check failed (${res.status}): ${text.slice(0, 200)}`);
    }
    return json || { ok: true };
  }

  async _postRpc(payload) {
    const res = await this._fetchWithLoopbackFallback(this.url, {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify(payload),
    });
    const sid = res.headers.get('mcp-session-id') || res.headers.get('Mcp-Session-Id');
    if (sid) this.sessionId = sid;

    if (res.status === 202 || res.status === 204) {
      return { status: res.status, data: null };
    }
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`MCP HTTP ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    const data = parseMcpResponseBody(text, res.headers.get('content-type') || '');
    if (data && data.error) {
      const err = new Error(`MCP RPC Error (${data.error.code}): ${data.error.message}`);
      err.rpcError = data.error;
      throw err;
    }
    return { status: res.status, data };
  }

  async initialize(force = false) {
    if (this.initialized && !force) return;
    if (this._initPromise && !force) return this._initPromise;
    const run = (async () => {
      this.initialized = false;
      this.sessionId = null;
      const { data } = await this._postRpc({
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'agentdock-universal-bridge', version: '1.6.1' },
        },
      });
      // Send notifications/initialized (best effort)
      try {
        await this._postRpc({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
          params: {},
        });
      } catch {
        // Some stateless MCP endpoints do not require initialized notification
      }
      this.initialized = true;
      return data?.result || {};
    })();
    this._initPromise = run;
    try {
      return await run;
    } finally {
      if (this._initPromise === run) this._initPromise = null;
    }
  }

  async _requestWithSessionRetry(method, params = {}) {
    await this.initialize();
    const call = async () =>
      this._postRpc({
        jsonrpc: '2.0',
        id: this.nextId++,
        method,
        params,
      });

    try {
      const { data } = await call();
      return data?.result;
    } catch (err) {
      if (err.status === 400 || err.status === 404) {
        // Session expired or restarted; re-initialize once and retry
        this.initialized = false;
        this.sessionId = null;
        await this.initialize(true);
        const { data } = await call();
        return data?.result;
      }
      throw err;
    }
  }

  async listTools() {
    const result = await this._requestWithSessionRetry('tools/list', {});
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callTool(name, args = {}) {
    return this._requestWithSessionRetry('tools/call', {
      name,
      arguments: args && typeof args === 'object' ? args : {},
    });
  }
}
