// Fallback RPC for the site: forwards read calls (and the wallet's own transactions) to Robinhood Chain.
// The public RPC is load-balanced and some nodes send a broken CORS header ("*, *"); browsers that land
// on one of those use this same-origin path instead. Only the methods the site needs are let through.
const UPSTREAM = "https://rpc.mainnet.chain.robinhood.com";
const ALLOWED = new Set([
  "eth_chainId", "net_version", "eth_blockNumber", "eth_call", "eth_estimateGas", "eth_gasPrice",
  "eth_maxPriorityFeePerGas", "eth_feeHistory", "eth_getBalance", "eth_getCode", "eth_getLogs",
  "eth_getBlockByNumber", "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_getTransactionByHash",
  "eth_sendRawTransaction",
]);

let UPSTREAM_KEYED = "";
// the login wallet may call this from its own frame, so answer cross-origin requests too (abuse is held back by the
// method allowlist here and a Cloudflare rate-limit rule on /rpc, not by CORS)
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "600" };
const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store", ...CORS };

export async function onRequestPost({ request, env }) {
  UPSTREAM_KEYED = env && env.RPC_URL ? env.RPC_URL : "";  // optional private RPC (secret), set in Cloudflare Pages settings
  const body = await request.text();
  if (body.length > 256 * 1024) return new Response("request too large", { status: 413, headers: CORS });
  let msg;
  try { msg = JSON.parse(body); } catch { return new Response("bad json", { status: 400, headers: CORS }); }
  const list = Array.isArray(msg) ? msg : [msg];
  if (list.length === 0 || list.length > 200 || !list.every(m => m && ALLOWED.has(m.method))) {
    return new Response("method not allowed", { status: 403, headers: CORS });
  }
  const upstream = UPSTREAM_KEYED || UPSTREAM;
  const send = async (payload) => {
    let r;
    for (let i = 0; i < 3; i++) {
      r = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      if (r.status !== 429 && r.status < 500) break;
      await new Promise(f => setTimeout(f, 400 * (i + 1)));
    }
    return r;
  };
  if (!Array.isArray(msg)) {
    const r = await send(msg);
    return new Response(r.body, { status: r.status, headers: JSON_HEADERS });
  }
  // the keyed plan takes at most 3 calls per batch: split, send a few at a time, put the answers back together
  const CHUNK = UPSTREAM_KEYED ? 3 : 200, PARALLEL = 6;
  const chunks = [];
  for (let i = 0; i < list.length; i += CHUNK) chunks.push(list.slice(i, i + CHUNK));
  const out = [];
  for (let i = 0; i < chunks.length; i += PARALLEL) {
    const res = await Promise.all(chunks.slice(i, i + PARALLEL).map(async c => {
      const r = await send(c);
      const j = await r.json().catch(() => null);
      return Array.isArray(j) ? j : c.map(m => ({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "upstream error " + r.status } }));
    }));
    res.forEach(a => out.push(...a));
  }
  return new Response(JSON.stringify(out), { status: 200, headers: JSON_HEADERS });
}

function _unused(r) {
  return new Response(r.body, { status: r.status, headers: JSON_HEADERS });
}

export function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export function onRequest() {
  return new Response("POST only", { status: 405, headers: CORS });
}
