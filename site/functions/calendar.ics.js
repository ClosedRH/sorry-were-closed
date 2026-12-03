// /calendar.ics — the next opening as a calendar feed.
// Subscribe once (webcal://sorrywereclosed.xyz/calendar.ics) and the event follows the bell.
// Apple Calendar and Outlook refresh it often; Google Calendar refreshes subscriptions slowly (hours),
// so the site also offers a one-off Google link for the opening that is already drawn.
// ?download=1 serves the same file as an attachment (one-off import). Other query strings share the cached answer.
const PUBLIC = "https://rpc.mainnet.chain.robinhood.com";
const HOOK = "0xF08C33803d7718B5a578F8AC4383aEd9E348e880";
const SEL = { nextOpen: "0xfd6bacbe", sessionEnd: "0x6ca9ec47", sessionNumber: "0x10c7868f", marketStatus: "0xe0e081d7" };

async function call(url, data) {
  const r = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: HOOK, data }, "latest"] }),
  });
  const j = await r.json();
  if (!j || typeof j.result !== "string") throw new Error("rpc");
  return j.result;
}
const word = (hex, i = 0) => BigInt("0x" + (hex.slice(2 + 64 * i, 2 + 64 * (i + 1)) || "0"));

async function readChain(env) {
  const urls = [env && env.RPC_URL, PUBLIC].filter(Boolean);
  let last;
  for (const u of urls) {
    try {
      const [o, e, n, ms] = await Promise.all([call(u, SEL.nextOpen), call(u, SEL.sessionEnd), call(u, SEL.sessionNumber), call(u, SEL.marketStatus)]);
      return { open: Number(word(o)), end: Number(word(e)), n: Number(word(n)), needsBell: word(ms, 2) !== 0n };
    } catch (err) { last = err; }
  }
  throw last;
}

const ics = d => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const esc = s => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");

function build(c) {
  const now = new Date();
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Sorry We're Closed//Shop hours//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:Sorry We're Closed: shop hours",
    "X-WR-CALDESC:The one hour a day $CLOSED trades. The next opening is drawn on-chain 12 to 24 hours ahead.",
    "X-PUBLISHED-TTL:PT15M", "REFRESH-INTERVAL;VALUE=DURATION:PT15M",
  ];
  // between closing and the bell, the next opening isn't drawn yet: publish nothing rather than a stale time
  if (c && !c.needsBell && c.end * 1000 > now.getTime()) {
    const start = new Date(c.open * 1000), end = new Date(c.end * 1000);
    lines.push(
      "BEGIN:VEVENT",
      `UID:closed-shop-${c.n}@sorrywereclosed.xyz`,
      `DTSTAMP:${ics(now)}`, `DTSTART:${ics(start)}`, `DTEND:${ics(end)}`,
      `SUMMARY:${esc(`$CLOSED Shop #${c.n} is open`)}`,
      `DESCRIPTION:${esc("One hour only. The first 2 minutes cost 80% falling to 1%, and a surprise 3-minute happy hour drops the fee to 0%.\nhttps://sorrywereclosed.xyz")}`,
      "URL:https://sorrywereclosed.xyz", "LOCATION:sorrywereclosed.xyz", "TRANSP:TRANSPARENT",
      "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT10M", `DESCRIPTION:${esc(`$CLOSED Shop #${c.n} opens in 10 minutes`)}`, "END:VALARM",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  // RFC 5545: CRLF line ends, lines folded at 75 octets
  return lines.map(l => {
    const out = []; let s = l;
    while (new TextEncoder().encode(s).length > 75) {
      let cut = 74; while (new TextEncoder().encode(s.slice(0, cut)).length > 74) cut--;
      out.push(s.slice(0, cut)); s = " " + s.slice(cut);
    }
    out.push(s); return out.join("\r\n");
  }).join("\r\n") + "\r\n";
}

export async function onRequestGet({ request, env, waitUntil }) {
  const url = new URL(request.url);
  const dl = url.searchParams.has("download");
  // one chain read per minute at most, whatever the traffic: the answer is cached at the edge
  const cache = caches.default;
  const key = new Request(`${url.origin}/calendar.ics?v=1${dl ? "&download=1" : ""}`);
  const hit = await cache.match(key);
  if (hit) return hit;
  let c;
  try { c = await readChain(env); }
  catch (e) {
    // a calendar app that gets an error keeps its last copy; an empty file would delete the event
    return new Response("chain unreachable, try again shortly", { status: 503, headers: { "retry-after": "120", "cache-control": "no-store" } });
  }
  const res = new Response(build(c), {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "cache-control": "public, max-age=60",
      ...(dl ? { "content-disposition": 'attachment; filename="closed-next-opening.ics"' } : {}),
    },
  });
  waitUntil(cache.put(key, res.clone()));
  return res;
}
