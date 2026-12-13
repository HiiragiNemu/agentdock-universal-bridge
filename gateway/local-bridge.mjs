/**
 * Local zero-Docker WebSocket bridge connecting gateway/worker.mjs directly to
 * native AgentDock (http://127.0.0.1:8765/mcp) with your local Bearer Token.
 *
 * Environment variables:
 *   GATEWAY_ORIGIN        e.g. https://your-gateway.workers.dev
 *   BRIDGE_TOKEN          Shared secret matching Worker BRIDGE_TOKEN
 *   AGENTDOCK_LOCAL_URL   Default: http://127.0.0.1:8765
 *   AGENTDOCK_AUTH_TOKEN  Bearer token from AgentDock (Windows/macOS panel or Linux /etc/agentdock/agentdock.env)
 */

const origin = (process.env.GATEWAY_ORIGIN || '').replace(/\/+$/, '');
const bridgeToken = process.env.BRIDGE_TOKEN || '';
let localBase = (process.env.AGENTDOCK_LOCAL_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
const agentdockToken = process.env.AGENTDOCK_AUTH_TOKEN || '';

const HOP_BY_HOP_RESP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
]);

if (!origin || !bridgeToken || !agentdockToken) {
  console.error('Missing required env vars: GATEWAY_ORIGIN, BRIDGE_TOKEN, AGENTDOCK_AUTH_TOKEN');
  process.exit(1);
}

if (typeof WebSocket !== 'function') {
  console.error('Built-in WebSocket is unavailable in this Node.js version. Please upgrade to Node.js >= 22.4.');
  process.exit(1);
}

const wsUrl = `${origin.replace(/^http/, 'ws')}/__bridge`;
let retry = 0;
let activeWs = null;
let reconnectTimer = null;
let shuttingDown = false;

function safeSend(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(payload);
    } catch {
      // Socket closed concurrently while response was being serialized
    }
  }
}

async function fetchLocalWithFallback(reqPath, init) {
  try {
    return await fetch(`${localBase}${reqPath}`, init);
  } catch (err) {
    // On IPv6-first Linux hosts, localhost may resolve to ::1 while AgentDock binds 127.0.0.1
    try {
      const u = new URL(localBase);
      if (u.hostname === 'localhost') {
        u.hostname = '127.0.0.1';
        const fallbackBase = u.toString().replace(/\/+$/, '');
        const res = await fetch(`${fallbackBase}${reqPath}`, init);
        localBase = fallbackBase;
        return res;
      }
    } catch {}
    throw err;
  }
}

function filterForwardedResponseHeaders(resHeaders) {
  const out = [];
  for (const [k, v] of resHeaders.entries()) {
    if (!HOP_BY_HOP_RESP_HEADERS.has(k.toLowerCase())) {
      out.push([k, v]);
    }
  }
  return out;
}

function connect() {
  if (shuttingDown) return;
  console.log(`[bridge] Connecting to ${wsUrl} -> forwarding to ${localBase}`);
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${bridgeToken}` },
  });
  activeWs = ws;

  let hb = null;
  ws.addEventListener('open', () => {
    retry = 0;
    console.log('[bridge] Connected.');
    hb = setInterval(() => {
      safeSend(ws, 'ping');
    }, 20000);
  });

  ws.addEventListener('message', async evt => {
    if (evt.data === 'pong') return;
    let msg;
    try { msg = JSON.parse(String(evt.data)); } catch { return; }
    if (msg.t !== 'request') return;

    try {
      const headers = new Headers(msg.headers || []);
      headers.set('Authorization', `Bearer ${agentdockToken}`);
      headers.set('Accept-Encoding', 'identity');
      const res = await fetchLocalWithFallback(msg.path, {
        method: msg.method || 'POST',
        headers,
        body: msg.method === 'POST' ? msg.body : undefined,
        signal: AbortSignal.timeout(105_000),
      });
      const text = await res.text();
      safeSend(ws, JSON.stringify({
        t: 'response',
        id: msg.id,
        status: res.status,
        headers: filterForwardedResponseHeaders(res.headers),
        body: text,
      }));
    } catch (err) {
      safeSend(ws, JSON.stringify({
        t: 'response',
        id: msg.id,
        status: 502,
        headers: [['content-type', 'application/json']],
        body: JSON.stringify({ error: err?.message || 'Local AgentDock unreachable' }),
      }));
    }
  });

  ws.addEventListener('close', evt => {
    if (hb) clearInterval(hb);
    if (shuttingDown) return;
    const delay = Math.min(30000, 1000 * 2 ** Math.min(retry++, 5));
    console.log(`[bridge] Disconnected (${evt.code}). Reconnecting in ${delay}ms...`);
    reconnectTimer = setTimeout(connect, delay);
  });

  ws.addEventListener('error', err => {
    console.error('[bridge] WebSocket error:', err?.message || err);
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    shuttingDown = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    try { activeWs?.close(1000, 'Shutdown'); } catch {}
    process.exit(0);
  });
}

connect();
