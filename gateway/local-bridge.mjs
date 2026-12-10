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
const localBase = (process.env.AGENTDOCK_LOCAL_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
const agentdockToken = process.env.AGENTDOCK_AUTH_TOKEN || '';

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

function connect() {
  console.log(`[bridge] Connecting to ${wsUrl} -> forwarding to ${localBase}`);
  const ws = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${bridgeToken}` },
  });

  let hb = null;
  ws.addEventListener('open', () => {
    retry = 0;
    console.log('[bridge] Connected.');
    hb = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send('ping');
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
      const res = await fetch(`${localBase}${msg.path}`, {
        method: msg.method || 'POST',
        headers,
        body: msg.method === 'POST' ? msg.body : undefined,
      });
      const text = await res.text();
      ws.send(JSON.stringify({
        t: 'response',
        id: msg.id,
        status: res.status,
        headers: [...res.headers.entries()],
        body: text,
      }));
    } catch (err) {
      ws.send(JSON.stringify({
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
    const delay = Math.min(30000, 1000 * 2 ** Math.min(retry++, 5));
    console.log(`[bridge] Disconnected (${evt.code}). Reconnecting in ${delay}ms...`);
    setTimeout(connect, delay);
  });

  ws.addEventListener('error', err => {
    console.error('[bridge] WebSocket error:', err?.message || err);
  });
}

connect();
