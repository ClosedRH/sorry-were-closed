// /api/contest — entries for the community contests (see /contest/ and /contest.json).
// GET: is the current contest open, and how many entries so far (only once there are SHOW_FROM or more;
// no entry details are ever public).
// POST: one entry. Checked here: the contest window, an X handle, a post link on that same account,
// optional wallet, a country, a honeypot and a per-visitor rate limit. Stored in KV (binding CONTEST):
//   e:<contest>:<handle>      the entry (one per handle)
//   p:<contest>:<post id>     guard so one post can't be entered twice
//   rl:<hash>                 rate-limit counter, expires after an hour
// The visitor's IP is never stored, only a salted hash, so the team can spot one person entering with several
// accounts when judging.
const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store" };
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
const WALLET = /^0x[0-9a-fA-F]{40}$/;
const RATE_MAX = 5; // entries tried per visitor per hour
const SHOW_FROM = 5; // the public count stays hidden until there are this many entries (owner, 5 Dec)
const shown = (n) => (n >= SHOW_FROM ? n : null);

const out = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

async function config(ctx) {
  const r = await ctx.env.ASSETS.fetch(new URL("/contest.json", ctx.request.url));
  if (!r.ok) throw new Error("no contest config");
  return r.json();
}

function windowState(c, now = Date.now()) {
  const o = Date.parse(c.opens), z = Date.parse(c.closes);
  return now < o ? "soon" : now > z ? "closed" : "open";
}

async function sha256(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// https://x.com/<user>/status/<id> (also twitter.com, mobile., www., with ?query) -> {user, id}
function parsePost(link) {
  let u;
  try { u = new URL(String(link).trim()); } catch { return null; }
  if (!/^(www\.|mobile\.)?(x|twitter)\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/(\d{5,25})\/?$/);
  return m ? { user: m[1], id: m[2] } : null;
}

async function countEntries(kv, id) {
  let n = 0, cursor;
  do {
    const page = await kv.list({ prefix: `e:${id}:`, cursor });
    n += page.keys.length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return n;
}

export async function onRequestGet(ctx) {
  try {
    const c = await config(ctx);
    const kv = ctx.env.CONTEST;
    return out({ id: c.id, state: windowState(c), entries: kv ? shown(await countEntries(kv, c.id)) : null });
  } catch {
    return out({ error: "Contest info isn't available right now." }, 500);
  }
}

export async function onRequestPost(ctx) {
  const kv = ctx.env.CONTEST;
  if (!kv) return out({ error: "Entries aren't open yet. Try again soon." }, 503);
  let c;
  try { c = await config(ctx); } catch { return out({ error: "Contest info isn't available right now." }, 500); }
  if (windowState(c) === "soon") return out({ error: "The contest hasn't started yet." }, 400);
  if (windowState(c) === "closed") return out({ error: "Entries are closed for this contest." }, 400);

  let f;
  try { f = await ctx.request.json(); } catch { return out({ error: "Couldn't read the form. Reload and try again." }, 400); }
  if (f.website) return out({ ok: true }); // honeypot: bots fill every field; say nothing

  const handle = String(f.handle || "").trim().replace(/^@/, "");
  if (!HANDLE.test(handle)) return out({ error: "That X handle doesn't look right. Use letters, numbers and _ only." }, 400);
  const post = parsePost(f.post);
  if (!post) return out({ error: "Paste the link to your post, like https://x.com/you/status/123…" }, 400);
  if (post.user.toLowerCase() !== handle.toLowerCase())
    return out({ error: "The post has to be on the account you're entering with." }, 400);
  const wallet = String(f.wallet || "").trim();
  if (wallet && !WALLET.test(wallet)) return out({ error: "The wallet address should start with 0x and have 42 characters. You can leave it empty." }, 400);
  const country = String(f.country || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) return out({ error: "Pick your country so we can send the right gift card." }, 400);
  if (f.agree !== true) return out({ error: "Please confirm you've read the rules." }, 400);

  const ip = ctx.request.headers.get("cf-connecting-ip") || "";
  const who = await sha256(`${c.id}|${ip}|${ctx.env.CONTEST_SALT || "sorry-were-closed"}`);
  const rlKey = `rl:${who.slice(0, 32)}`;
  const tries = parseInt((await kv.get(rlKey)) || "0", 10);
  if (tries >= RATE_MAX) return out({ error: "Too many tries from here. Wait an hour and try again." }, 429);
  await kv.put(rlKey, String(tries + 1), { expirationTtl: 3600 });

  const eKey = `e:${c.id}:${handle.toLowerCase()}`;
  const pKey = `p:${c.id}:${post.id}`;
  if (await kv.get(eKey)) return out({ error: "This account has already entered. One entry per person." }, 409);
  if (await kv.get(pKey)) return out({ error: "This post has already been entered." }, 409);

  const entry = {
    contest: c.id,
    handle,
    post: `https://x.com/${post.user}/status/${post.id}`,
    wallet: wallet || null,
    country,
    at: new Date().toISOString(),
    who: who.slice(0, 16), // same value = same connection; a hint for judging, not proof
  };
  await kv.put(eKey, JSON.stringify(entry));
  await kv.put(pKey, handle.toLowerCase());
  return out({ ok: true, entries: shown(await countEntries(kv, c.id)) });
}
