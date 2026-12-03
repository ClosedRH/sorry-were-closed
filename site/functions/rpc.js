// /rpc — the site's own path to Robinhood Chain.
// Used when a visitor's browser can't reach the public RPC (some of its nodes send a broken CORS header),
// and by the login wallet. It forwards only what the site needs, to a private RPC (secret RPC_URL) when set,
// falling back to the public one. Abuse is held back here (methods, sizes, log filters) and by a Cloudflare
// rate-limit rule on /rpc (100 requests / 10 s per IP).
const PUBLIC = "https://rpc.mainnet.chain.robinhood.com";
const FIRST_BLOCK = 128896644; // the $CLOSED deploy block: nothing of ours is older
const LOG_ADDRESSES = new Set([
  "0xf08c33803d7718b5a578f8ac4383aed9e348e880", // bell hook
  "0x95b897d89ef49b7be669a25a54ce1f79bc7f1db1", // LP locker
  "0xf74987da50294435a80291c439d70827592bfc47", // shop
  "0x3ad6634f9fb1b8a429782e0823770de61b50d469", // hour deeds
  "0x93c396fa793a930a0c700449bad634e17a5e9d20", // door notes
  "0xc5d576e656ae3347da7352d9832b098b990c0f75", // token
  "0x8366a39cc670b4001a1121b8f6a443a643e40951", // Uniswap v4 PoolManager (swaps)
]);
const ALLOWED = new Set([
  "eth_chainId", "net_version", "eth_blockNumber", "eth_call", "eth_estimateGas", "eth_gasPrice",
  "eth_maxPriorityFeePerGas", "eth_feeHistory", "eth_getBalance", "eth_getCode", "eth_getLogs",
  "eth_getBlockByNumber", "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_getTransactionByHash",
  "eth_sendRawTransaction",
]);
const MAX_BATCH = 20;
const CORS = {
  "access-control-allow-origin": "*", // the login wallet calls from its own frame
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "600",
};
const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store", ...CORS };

function blockNum(tag) {
  if (typeof tag !== "string") return null;
  if (/^0x[0-9a-f]+$/i.test(tag)) return parseInt(tag, 16);
  return null; // "latest", "safe", …
}

// why a call is refused, or "" when it may go through
function check(m) {
  if (!m || typeof m !== "object" || !ALLOWED.has(m.method)) return "method not allowed";
  const p = Array.isArray(m.params) ? m.params : [];
  if (m.method === "eth_call" || m.method === "eth_estimateGas") {
    if (p.length > 2) return "state overrides are not allowed";
  }
  if (m.method === "eth_getLogs") {
    const f = p[0];
    if (!f || typeof f !== "object" || f.blockHash) return "logs need an address and a block range";
    const addrs = (Array.isArray(f.address) ? f.address : [f.address]).filter(Boolean).map(a => String(a).toLowerCase());
    if (!addrs.length || !addrs.every(a => LOG_ADDRESSES.has(a))) return "logs only for the $CLOSED contracts";
    const from = blockNum(f.fromBlock);
    if (from === null || from < FIRST_BLOCK) return `logs only from block ${FIRST_BLOCK}`;
  }
  return "";
}

async function forward(url, payload) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  return { status: r.status, text: await r.text() };
}

// keyed upstream first; if it is rate-limited (HTTP 429 or a JSON 429), down or unreachable, the public RPC once
async function send(keyed, payload) {
  if (keyed) {
    try {
      const r = await forward(keyed, payload);
      const limited = r.text.length < 400 && /"code"\s*:\s*429/.test(r.text);
      if (r.status !== 429 && r.status < 500 && !limited) return r;
    } catch (e) { /* fall through to the public RPC */ }
  }
  return forward(PUBLIC, payload);
}

const err = (id, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message } });

export async function onRequestPost({ request, env }) {
  const body = await request.text();
  if (body.length > 64 * 1024) return new Response("request too large", { status: 413, headers: CORS });
  let msg;
  try { msg = JSON.parse(body); } catch { return new Response("bad json", { status: 400, headers: CORS }); }
  const list = Array.isArray(msg) ? msg : [msg];
  if (list.length === 0 || list.length > MAX_BATCH) return new Response("batch too large", { status: 413, headers: CORS });
  const keyed = env && env.RPC_URL ? env.RPC_URL : "";

  try {
    if (!Array.isArray(msg)) {
      const why = check(msg);
      if (why) return new Response(JSON.stringify(err(msg && msg.id, why)), { status: 200, headers: JSON_HEADERS });
      const r = await send(keyed, msg);
      return new Response(r.text, { status: r.status, headers: JSON_HEADERS });
    }
    // batches: refuse bad calls one by one; the keyed plan takes at most 3 calls per batch, so split
    const out = [], ok = [];
    for (const m of list) { const why = check(m); why ? out.push(err(m && m.id, why)) : ok.push(m); }
    const CHUNK = keyed ? 3 : MAX_BATCH;
    const chunks = [];
    for (let i = 0; i < ok.length; i += CHUNK) chunks.push(ok.slice(i, i + CHUNK));
    const res = await Promise.all(chunks.map(async c => {
      try {
        const r = await send(keyed, c);
        const j = JSON.parse(r.text);
        if (Array.isArray(j)) return j;
      } catch (e) { /* reported per call below */ }
      return c.map(m => ({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "upstream error" } }));
    }));
    res.forEach(a => out.push(...a));
    return new Response(JSON.stringify(out), { status: 200, headers: JSON_HEADERS });
  } catch (e) {
    return new Response(JSON.stringify(err(null, "upstream unreachable")), { status: 502, headers: JSON_HEADERS });
  }
}

export function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export function onRequest() {
  return new Response("POST only", { status: 405, headers: CORS });
}
