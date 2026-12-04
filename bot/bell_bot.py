#!/usr/bin/env python3
"""
Sorry We're Closed ($CLOSED) bell bot.

- Reads the RandomBellHook on Robinhood Chain every POLL seconds (chain time, not server time).
- When a session has ended and nobody rang yet, signs and sends ringBell() from its own gas wallet.
- Sends announcements: new opening time, 60 and 10 minutes before, opening bell, closing.
- Telegram is optional (TG_TOKEN / TG_CHAT in .env). Without it, messages only go to the log.
- X is optional (x.env from closed-x-login.py). Only the schedule, the opening and happy hour go to X,
  at most X_DAILY_CAP posts a UTC day, never with links. Tokens rotate; current ones live in x_tokens.json.

The wallet holds only gas money and has no rights on the token or the pool.
The key file is read once at start and never printed.
"""
import json, os, sys, time, logging, random, datetime as dt
import requests
from zoneinfo import ZoneInfo
from eth_account import Account

HOME = os.environ.get("BELL_HOME", "/opt/bell")
CFG = json.load(open(os.path.join(HOME, "config.json")))
STATE_PATH = os.path.join(HOME, "state.json")

SEL = {"nextOpen": "0xfd6bacbe", "marketStatus": "0xe0e081d7", "sessionNumber": "0x10c7868f", "ringBell": "0xd1df1252",
       "collectFees": "0xc8796572", "buyback": "0xf8ec6911", "buybackBalance": "0xa8b51fc8",
       "sessionEnd": "0x6ca9ec47", "ringAndTip": "0xee097149", "settle": "0x8df82800",
       "happyStart": "0x379dc7ed", "happySession": "0x501e3462", "drawHappy": "0x89acfad5",
       "drawBlock": "0xed7dd932", "canReveal": "0xa9842610"}
BUYBACK_FIRST = (2 * 60 + 15, 10 * 60)  # first buyback: random time in this window after opening (locker allows from minute 2)
BUYBACK_GAP = (5 * 60 + 15, 12 * 60)    # then random gaps (locker cooldown is 5 minutes)
BUYBACK_STOP_BEFORE_END = 2 * 60        # leave the last two minutes alone
COLLECT_MIN_GAP = 4 * 60
RNG = random.SystemRandom()
SESSION = 3600
HAPPY_LEN = 180
HAPPY_FROM = 600
HAPPY_SLOTS = 13
MAX_RINGS_PER_DAY = 3
LOW_BALANCE_WEI = 5 * 10**14  # 0.0005 ETH

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", stream=sys.stdout)
log = logging.getLogger("bell")


def load_env():
    env = {}
    p = os.path.join(HOME, ".env")
    if os.path.exists(p):
        for line in open(p):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    return env


ENV = load_env()


def rpc(method, params):
    last = None
    for attempt in range(2):
        try:
            r = requests.post(CFG["rpc"], json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params}, timeout=15)
            j = r.json()
            if "error" in j:
                raise RuntimeError(j["error"].get("message", str(j["error"])))
            return j["result"]
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1)
    raise last


def call(sel):
    return rpc("eth_call", [{"to": CFG["hook"], "data": sel}, "latest"])


def words(hexdata):
    h = hexdata[2:]
    return [int(h[i:i + 64], 16) for i in range(0, len(h), 64)]


def read_market():
    blk = rpc("eth_getBlockByNumber", ["latest", False])
    now = int(blk["timestamp"], 16)
    nxt = words(call(SEL["nextOpen"]))[0]
    o, elapsed, needs = words(call(SEL["marketStatus"]))[:3]
    n = words(call(SEL["sessionNumber"]))[0]
    end = words(call(SEL["sessionEnd"]))[0]
    try:  # happy hour of the current session only (drawn on the spot, never known ahead)
        happy = words(call(SEL["happyStart"]))[0] if words(call(SEL["happySession"]))[0] == n else 0
    except Exception:  # noqa: BLE001  (older hook without happy hour)
        happy = 0
    return {"now": now, "nextOpen": nxt, "end": end, "happy": happy, "open": bool(o), "elapsed": elapsed, "needsBell": bool(needs), "session": n}


def load_state():
    try:
        return json.load(open(STATE_PATH))
    except Exception:  # noqa: BLE001
        return {}


def save_state(s):
    tmp = STATE_PATH + ".tmp"
    json.dump(s, open(tmp, "w"))
    os.replace(tmp, STATE_PATH)


def fmt(ts):
    d = dt.datetime.fromtimestamp(ts, dt.timezone.utc)
    et = d.astimezone(ZoneInfo("America/New_York"))
    return f"{d:%a %H:%M} UTC · {et:%H:%M} New York"


X_DAILY_CAP = 10
X_TOKENS = os.path.join(HOME, "x_tokens.json")


def _read_env(name):
    env = {}
    p = os.path.join(HOME, name)
    if os.path.exists(p):
        for line in open(p):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    return env


class XPoster:
    """OAuth 2.0 user-context poster for @ClosedRH. Secrets are never logged."""

    def __init__(self):
        self.env = _read_env("x.env")
        self.ok = bool(self.env.get("X_CLIENT_ID") and self.env.get("X_REFRESH_TOKEN"))
        self.alerted_day = None

    def _tokens(self):
        try:
            return json.load(open(X_TOKENS))
        except Exception:  # noqa: BLE001
            return {"access": self.env.get("X_ACCESS_TOKEN", ""), "refresh": self.env["X_REFRESH_TOKEN"], "exp": 0}

    def _save(self, t):
        tmp = X_TOKENS + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(t, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, X_TOKENS)

    def _refresh(self, t):
        r = requests.post("https://api.x.com/2/oauth2/token", timeout=20,
                          auth=(self.env["X_CLIENT_ID"], self.env["X_CLIENT_SECRET"]),
                          data={"grant_type": "refresh_token", "refresh_token": t["refresh"],
                                "client_id": self.env["X_CLIENT_ID"]})
        if r.status_code != 200:
            raise RuntimeError(f"token refresh HTTP {r.status_code}")
        j = r.json()
        t = {"access": j["access_token"], "refresh": j.get("refresh_token", t["refresh"]),
             "exp": int(time.time()) + int(j.get("expires_in", 7200)) - 300}
        self._save(t)  # saved before use: the old refresh token is now spent
        return t

    def _access(self, force=False):
        t = self._tokens()
        if force or not t.get("access") or time.time() >= t.get("exp", 0):
            t = self._refresh(t)
        return t["access"]

    def whoami(self):
        r = requests.get("https://api.x.com/2/users/me", timeout=20,
                         headers={"Authorization": "Bearer " + self._access()})
        return r.status_code, (r.json().get("data") or {}).get("username")

    def _upload(self, png, st, day):
        """Upload one PNG; returns the media id, or None (then the post goes out as text only)."""
        if st.get("x_media_off") == day:
            return None
        try:
            r = requests.post("https://api.x.com/2/media/upload", timeout=40,
                              files={"media": ("receipt.png", png, "image/png")}, data={"media_category": "tweet_image"},
                              headers={"Authorization": "Bearer " + self._access()})
            if r.status_code in (200, 201):
                return (r.json().get("data") or {}).get("id")
            log.warning("x: media upload HTTP %s %s", r.status_code, r.text[:200])
        except Exception as e:  # noqa: BLE001
            log.warning("x: media upload failed: %s", type(e).__name__)
        st["x_media_off"] = day  # don't keep trying (and paying) today; text posts still go out
        return None

    def post(self, text, st, image=None):
        if not self.ok:
            return False
        day = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d")
        cnt = st.setdefault("x_count", {})
        if cnt.get(day, 0) >= X_DAILY_CAP:
            log.warning("x: daily cap reached, skipped")
            return False
        body = {"text": text[:280]}
        if image:
            mid = self._upload(image, st, day)
            if mid:
                body["media"] = {"media_ids": [str(mid)]}
        for attempt in range(2):
            try:
                r = requests.post("https://api.x.com/2/tweets", timeout=20, json=body,
                                  headers={"Authorization": "Bearer " + self._access(force=attempt == 1)})
            except Exception as e:  # noqa: BLE001
                log.warning("x: post failed: %s", type(e).__name__)
                return False
            if r.status_code in (200, 201):
                st["x_count"] = {day: cnt.get(day, 0) + 1}
                log.info("x: posted %s", (r.json().get("data") or {}).get("id"))
                return True
            if r.status_code == 401 and attempt == 0:
                continue
            log.warning("x: post HTTP %s %s", r.status_code, r.text[:200])
            if r.status_code in (401, 403) and self.alerted_day != day:
                self.alerted_day = day
                announce("⚠️ X posting failed (sign-in). Run closed-x-login.py on the Mac again.")
            return False
        return False


# ---- wording ----
# Each message has several versions. One is picked at random, never the same as last time for that message.
_LAST = {}


def _pick(kind, options):
    choices = [o for o in options if o != _LAST.get(kind)] or options
    text = RNG.choice(choices)
    _LAST[kind] = text
    return text


DRAWS = "sorrywereclosed.xyz/#draws"
FEES_LINE = ("The first 2 minutes cost 80% falling to 1%, and every bit of that goes to buyback and burn. "
             "Somewhere between minute 10 and 50, a 3-minute happy hour with no pool fee.")


def tg_schedule(n, t):
    return _pick("tg_schedule", [
        f"🔔 Shop #{n} opens {fmt(t)}.\nOne hour, then we lock up again.\n{FEES_LINE}\nHow this time was drawn: {DRAWS}",
        f"🔔 The bell has rung. Next opening: Shop #{n}, {fmt(t)}.\nSet an alarm, we won't wait.\n{FEES_LINE}\nDraw, checked from the chain: {DRAWS}",
        f"🔔 New hours on the door: Shop #{n} opens {fmt(t)}.\nNobody picked this time, not even us.\n{FEES_LINE}\nCheck the draw yourself: {DRAWS}",
        f"🔔 Shop #{n} is booked for {fmt(t)}.\nSixty minutes of business, then the shutters come down.\n{FEES_LINE}\nHow it was drawn: {DRAWS}",
    ])


def tg_hour(n, t):
    return _pick("tg_hour", [
        f"⏰ About an hour until Shop #{n} opens ({fmt(t)}).",
        f"⏰ One hour to go. Shop #{n} opens {fmt(t)}. Top up your wallet now, not at the bell.",
        f"⏰ We open in about an hour ({fmt(t)}). The kettle's on.",
        f"⏰ Heads up: Shop #{n} opens in roughly an hour, {fmt(t)}.",
    ])


def tg_ten(n):
    return _pick("tg_ten", [
        "⏰ 10 minutes to the opening bell. Sorry, we're still closed.",
        f"⏰ 10 minutes. Shop #{n} is sweeping the floor.",
        "⏰ Ten minutes. Remember: the first 2 minutes are the expensive ones.",
        "⏰ 10 minutes to go. Keys are in the door.",
    ])


def tg_open(n, end):
    return _pick("tg_open", [
        f"🟢 We're open! Shop #{n} closes at {fmt(end)}.",
        f"🟢 Lights on, door unlocked. Shop #{n} is open until {fmt(end)}.",
        f"🟢 Open for business. Shop #{n} closes at {fmt(end)}. Fee drops to 1% two minutes in.",
        f"🟢 Come on in, Shop #{n} is open until {fmt(end)}.",
    ])


def tg_happy(n, left):
    return _pick("tg_happy", [
        f"🍹 HAPPY HOUR. 0% pool fee for the next {left} minutes.",
        f"🍹 Surprise! Fees are on the house for {left} minutes.",
        f"🍹 Happy hour at Shop #{n}: no pool fee for {left} minutes.",
        f"🍹 It's happy hour. {left} minutes, zero fee. Go.",
    ])


def tg_overtime(n, end):
    return _pick("tg_overtime", [
        f"⏱️ Someone bought overtime! Shop #{n} now closes at {fmt(end)}.",
        f"⏱️ Five more minutes, paid in burned $CLOSED. Shop #{n} closes at {fmt(end)}.",
        f"⏱️ Overtime! The door stays open until {fmt(end)}.",
    ])


def tg_close(n):
    return _pick("tg_close", [
        "🔴 Sorry, we're closed. Drawing the next opening time…",
        f"🔴 Shop #{n} is closed. Counting the till and drawing the next opening…",
        "🔴 That's a wrap. Door's locked. The next opening is being drawn now.",
        "🔴 Closed! Thanks for stopping by. Next time coming up shortly.",
    ])


def x_schedule(n, t):
    return _pick("x_schedule", [
        f"🔔 Next opening is set.\nShop #{n} opens {fmt(t)}.\n\nWe're only open for an hour, and somewhere in there fees are on the house for 3 minutes. See you then ☕",
        f"🔔 Mark your calendar: Shop #{n} opens {fmt(t)}.\n\nOne hour, then we lock up again. Keep an eye out for the surprise happy hour 🍹",
        f"🔔 The bell has spoken. Shop #{n} opens {fmt(t)}.\n\nCome by while the lights are on. Happy hour shows up unannounced.",
        f"🔔 Shop #{n}: {fmt(t)}.\n\nDrawn on-chain, picked by nobody. One hour only.",
        f"🔔 New hours on the door.\nShop #{n} opens {fmt(t)}.\n\nWe'll leave the light on 🕯️",
    ])


def x_open(n, end):
    return _pick("x_open", [
        f"🟢 We're open! Shop #{n} is serving until {fmt(end)}.\n\nCome on in.",
        f"🟢 Lights on, door unlocked. Shop #{n} is open until {fmt(end)}.",
        f"🟢 Open for business. Shop #{n} closes at {fmt(end)}, so don't be late.",
        f"🟢 The sign just flipped. Shop #{n} is open until {fmt(end)}.",
    ])


def x_happy(n, left):
    return _pick("x_happy", [
        f"🍹 Happy hour at Shop #{n}! 0% pool fee for the next {left} minutes.",
        f"🍹 Surprise: it's happy hour. No pool fee at Shop #{n} for {left} minutes.",
        f"🍹 Happy hour just started. Fees are on the house for {left} minutes.",
        f"🍹 Psst. Shop #{n}, happy hour, {left} minutes, zero fee.",
    ])


XP = None


def announce(text, x_text=None, st=None, image=None):
    log.info("ANNOUNCE %s%s", text.replace("\n", " | "), " [+image]" if image else "")
    if x_text and XP is not None and st is not None:
        XP.post(x_text, st, image=image)
    tok, chat = ENV.get("TG_TOKEN"), ENV.get("TG_CHAT")
    if text.startswith("⚠️"):  # operations warnings go to the owner, never to the public channel
        chat = ENV.get("TG_ADMIN_CHAT")
    if tok and chat and image and not text.startswith("⚠️"):
        try:
            r = requests.post(f"https://api.telegram.org/bot{tok}/sendPhoto", timeout=30,
                              data={"chat_id": chat, "caption": text[:1024]},
                              files={"photo": ("receipt.png", image, "image/png")})
            if r.ok:
                return
            log.warning("telegram photo HTTP %s; sending text", r.status_code)
        except Exception as e:  # noqa: BLE001
            log.warning("telegram photo failed: %s; sending text", type(e).__name__)
    if tok and chat:
        try:
            requests.post(f"https://api.telegram.org/bot{tok}/sendMessage",
                          json={"chat_id": chat, "text": text, "disable_web_page_preview": True}, timeout=15)
        except Exception as e:  # noqa: BLE001
            log.warning("telegram failed: %s", type(e).__name__)


# ---- closing receipt ----
TOKEN = CFG.get("token", "0xC5d576E656ae3347Da7352D9832b098B990c0F75")
POOL_MANAGER = CFG.get("pool_manager", "0x8366a39cc670b4001a1121b8f6a443a643e40951")
POOL_ID = CFG.get("pool_id", "0x2b80a373a30fbb085778fa898a50a4054f70728279d2f67e1e705ba0ea44aaec")
T_SWAP = "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"
T_TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
T_BUYBACK = "0x19dce436477c8ec377992306a402bd2728800a3be453520cd9bcf8ef12946325"
ZERO_TOPIC = "0x" + "0" * 64
LOG_CHUNK = 2500


def block_at(ts):
    """Last block with timestamp <= ts (binary search on chain time)."""
    hi = int(rpc("eth_blockNumber", []), 16)
    lo = max(0, hi - 2_000_000)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        t = int(rpc("eth_getBlockByNumber", [hex(mid), False])["timestamp"], 16)
        if t <= ts:
            lo = mid
        else:
            hi = mid - 1
    return lo


def get_logs(address, topics, frm, to):
    out = []
    a = frm
    while a <= to:
        b = min(a + LOG_CHUNK - 1, to)
        out += rpc("eth_getLogs", [{"address": address, "topics": topics, "fromBlock": hex(a), "toBlock": hex(b)}])
        a = b + 1
    return out


def _s128(x):
    return x - (1 << 256) if x >> 255 else x


def session_receipt(start_ts, keeper=""):
    """Facts for one session, read from chain logs only: from its opening to now (the pool is shut after closing,
    so later swaps can't land in it; burns from the closing fee collection are included)."""
    b0, b1 = block_at(start_ts - 1) + 1, int(rpc("eth_blockNumber", []), 16)
    swaps = get_logs(POOL_MANAGER, [T_SWAP, POOL_ID], b0, b1)
    vol, buys, sells, trades = 0, 0, 0, 0
    wallets, senders = set(), {}
    for lg in swaps:
        h = lg["transactionHash"]
        if h not in senders:
            senders[h] = ""
            if len(senders) <= 400:  # wallet lookups are capped; counts and volume never are
                try:
                    senders[h] = rpc("eth_getTransactionByHash", [h])["from"].lower()
                except Exception:  # noqa: BLE001
                    pass
        if keeper and senders[h] == keeper.lower():
            continue  # the bot's own buybacks are reported separately
        w = words(lg["data"])
        a0 = _s128(w[0])  # ETH side from the swapper's view: negative = ETH paid in (a buy)
        vol += abs(a0)
        trades += 1
        if a0 < 0:
            buys += 1
        else:
            sells += 1
        if senders[h]:
            wallets.add(senders[h])
    burned = sum(int(lg["data"], 16) for lg in get_logs(TOKEN, [T_TRANSFER, None, ZERO_TOPIC], b0, b1))
    bb_eth = bb_tok = 0
    if CFG.get("locker"):
        for lg in get_logs(CFG["locker"], [T_BUYBACK], b0, b1):
            w = words(lg["data"])
            bb_eth += w[0]
            bb_tok += w[1]
    return {"trades": trades, "buys": buys, "sells": sells, "wallets": len(wallets), "vol": vol,
            "burned": burned, "bb_eth": bb_eth, "bb_tok": bb_tok}


def _tok(w):
    return f"{w / 1e18:,.0f}"


def receipt_texts(n, r, happy, next_line="The next opening is being drawn now."):
    hh = (dt.datetime.fromtimestamp(happy, dt.timezone.utc).strftime("%H:%M UTC") if happy else None)
    if r["trades"] == 0:
        tg = (f"🧾 Shop #{n} receipt: a quiet one. No trades this time.\n"
              f"Burned during the session: {_tok(r['burned'])} $CLOSED.\n"
              f"{next_line}")
        x = f"🧾 Shop #{n} closed without a single trade. A quiet hour.\n\n{next_line} 🔔"
        return tg, x
    lines = [f"🧾 Shop #{n} receipt",
             f"{r['trades']} trade{'s' if r['trades'] != 1 else ''} ({r['buys']} buy{'s' if r['buys'] != 1 else ''}, {r['sells']} sell{'s' if r['sells'] != 1 else ''}) from {r['wallets']} wallet{'s' if r['wallets'] != 1 else ''}",
             f"Volume: {r['vol'] / 1e18:.4f} ETH",
             f"Burned: {_tok(r['burned'])} $CLOSED" + (f", {_tok(r['bb_tok'])} of it from buybacks" if r['bb_tok'] else ""),
             f"Happy hour: {hh}" if hh else "Happy hour: didn't show up this time",
             f"{next_line} Every buyback and burn: sorrywereclosed.xyz/#receipts"]
    tg = "\n".join(lines)
    x = _pick("x_receipt", [
        f"🧾 Shop #{n} receipt\n\n{r['trades']} trade{'s' if r['trades'] != 1 else ''}, {r['wallets']} wallet{'s' if r['wallets'] != 1 else ''}\n{r['vol'] / 1e18:.4f} ETH volume\n{_tok(r['burned'])} $CLOSED burned 🔥\n\n{next_line} 🔔",
        f"🧾 Shop #{n} is closed. Today's till:\n\n{r['trades']} trade{'s' if r['trades'] != 1 else ''} from {r['wallets']} wallet{'s' if r['wallets'] != 1 else ''}\n{_tok(r['burned'])} $CLOSED burned\n\n{next_line}",
        f"🧾 Counting the till at Shop #{n}:\n\n{r['vol'] / 1e18:.4f} ETH traded, {r['trades']} trade{'s' if r['trades'] != 1 else ''}\n🔥 {_tok(r['burned'])} $CLOSED burned\n\n{next_line} 🔔",
    ])
    return tg, x


# ---- receipt card (PNG) ----
# A till receipt on the shop's cobalt plate. Pillow is optional: without it the bot posts text only.
FONT_DIR = "/usr/share/fonts/truetype/dejavu"
COBALT, PAPER, INK, RED, SUB = (36, 93, 197), (243, 244, 238), (35, 31, 32), (240, 71, 54), (91, 86, 87)


def _font(name, size):
    from PIL import ImageFont
    return ImageFont.truetype(os.path.join(FONT_DIR, name), size)


def _short(n):
    return f"{n / 1e9:.2f}B" if n >= 1e9 else f"{n / 1e6:.2f}M" if n >= 1e6 else f"{n / 1e3:.1f}k" if n >= 1e4 else f"{n:,.0f}"


def _wrap(draw, text, font, width):
    out, line = [], ""
    for w in text.split():
        t = (line + " " + w).strip()
        if draw.textlength(t, font=font) <= width:
            line = t
        else:
            out.append(line)
            line = w
    if line:
        out.append(line)
    return out


def receipt_card(n, r, open_ts, happy, next_line):
    """PNG bytes of the closing receipt, or None when Pillow is missing or drawing fails."""
    try:
        from PIL import Image, ImageDraw
        import io
        W, H = 1200, 675
        img = Image.new("RGB", (W, H), COBALT)
        d = ImageDraw.Draw(img)
        # left: headline on the cobalt plate
        serif_b, serif = _font("DejaVuSerif-Bold.ttf", 92), _font("DejaVuSerif.ttf", 38)
        sans, sans_s = _font("DejaVuSans.ttf", 30), _font("DejaVuSans.ttf", 26)
        x0 = 70
        size = 92
        while size > 56 and d.textlength(f"Shop #{n}", font=_font("DejaVuSerif-Bold.ttf", size)) > 540:
            size -= 4
        serif_b = _font("DejaVuSerif-Bold.ttf", size)
        d.text((x0, 92 + (92 - size)), f"Shop #{n}", font=serif_b, fill=PAPER)
        d.text((x0, 206), "is closed.", font=serif, fill=PAPER)
        y = 300
        for line in _wrap(d, next_line, sans, 470):
            d.text((x0, y), line, font=sans, fill=PAPER)
            y += 42
        stamp_y = max(y + 28, 400)
        d.text((x0, H - 90), "sorrywereclosed.xyz", font=sans_s, fill=(254, 238, 113))
        d.text((x0, H - 56), "One random hour a day on Robinhood Chain", font=_font("DejaVuSans.ttf", 20), fill=(200, 214, 240))
        # right: the receipt strip with a torn bottom edge
        rx0, rx1, ry0, ry1 = 640, 1130, 40, 610
        d.rectangle([rx0, ry0, rx1, ry1], fill=PAPER)
        tooth = 14
        pts = [(rx0, ry1)]
        x = rx0
        while x < rx1:
            pts += [(min(x + tooth, rx1), ry1 + tooth), (min(x + 2 * tooth, rx1), ry1)]
            x += 2 * tooth
        d.polygon(pts + [(rx1, ry1)], fill=PAPER)
        mono, mono_b = _font("DejaVuSansMono.ttf", 24), _font("DejaVuSansMono-Bold.ttf", 26)
        cols = 30  # characters across
        cw = d.textlength("M", font=mono)
        lx = rx0 + (rx1 - rx0 - cols * cw) / 2

        def row(y, left, right="", font=mono, color=INK):
            d.text((lx, y), left, font=font, fill=color)
            if right:
                d.text((lx + cols * cw - d.textlength(right, font=font), y), right, font=font, fill=color)

        def rule(y):
            row(y, "-" * cols, color=SUB)

        opened = dt.datetime.fromtimestamp(open_ts, dt.timezone.utc)
        y = ry0 + 30
        row(y, "SORRY WE'RE CLOSED".center(cols), font=mono_b); y += 36
        row(y, "closing receipt".center(cols), color=SUB); y += 40
        row(y, f"SHOP #{n}", opened.strftime("%d %b %Y").upper()); y += 32
        row(y, "OPENED", opened.strftime("%H:%M UTC")); y += 32
        rule(y); y += 32
        s = lambda k, one, many: f"{r[k]} {one if r[k] == 1 else many}"
        row(y, "TRADES", str(r["trades"])); y += 32
        row(y, "  buys / sells", f"{r['buys']} / {r['sells']}", color=SUB); y += 32
        row(y, "WALLETS", str(r["wallets"])); y += 32
        row(y, "VOLUME", f"{r['vol'] / 1e18:.4f} ETH"); y += 32
        row(y, "BURNED", f"{_short(r['burned'] / 1e18)} $CLOSED"); y += 32
        if r.get("bb_tok"):
            row(y, "  from buybacks", _short(r["bb_tok"] / 1e18), color=SUB); y += 32
        hh = dt.datetime.fromtimestamp(happy, dt.timezone.utc).strftime("%H:%M UTC") if happy else "no show"
        row(y, "HAPPY HOUR", hh); y += 32
        rule(y); y += 36
        row(y, "THANK YOU, COME AGAIN".center(cols), font=mono_b); y += 32
        row(y, "(we don't know when either)".center(cols), color=SUB)
        # the door sign, stamped on the plate (kept off the receipt so no number is covered)
        stamp = Image.new("RGBA", (330, 112), (0, 0, 0, 0))
        sd = ImageDraw.Draw(stamp)
        sd.rounded_rectangle([4, 4, 326, 108], radius=14, fill=PAPER + (255,), outline=RED + (255,), width=7)
        sf = _font("DejaVuSans-Bold.ttf", 60)
        sd.text((165 - sd.textlength("CLOSED", font=sf) / 2, 20), "CLOSED", font=sf, fill=RED + (255,))
        stamp = stamp.rotate(-7, expand=True, resample=Image.BICUBIC)
        img.paste(stamp, (x0 - 6, stamp_y), stamp)
        buf = io.BytesIO()
        img.save(buf, "PNG", optimize=True)
        return buf.getvalue()
    except Exception as e:  # noqa: BLE001
        log.warning("receipt card failed: %s: %s", type(e).__name__, e)
        return None


class Ringer:
    def __init__(self):
        key = open(os.path.join(HOME, "key.hex")).read().strip()
        self.acct = Account.from_key(key)
        del key
        log.info("gas wallet %s", self.acct.address)

    def balance(self):
        return int(rpc("eth_getBalance", [self.acct.address, "latest"]), 16)

    def ring(self):
        if CFG.get("shop"):
            return self.send(CFG["shop"], SEL["ringAndTip"], "ringAndTip")
        return self.send(CFG["hook"], SEL["ringBell"], "ringBell")

    def send(self, to, data, label):
        tx = {"from": self.acct.address, "to": to, "data": data}
        try:
            gas = int(rpc("eth_estimateGas", [tx]), 16)
        except Exception as e:  # noqa: BLE001
            log.info("%s would revert: %s", label, e)
            return None
        price = int(rpc("eth_gasPrice", []), 16)
        nonce = int(rpc("eth_getTransactionCount", [self.acct.address, "pending"]), 16)
        signed = self.acct.sign_transaction({
            "to": to, "data": data, "value": 0, "chainId": CFG["chain_id"],
            "nonce": nonce, "gas": int(gas * 1.3) + 5000 + (80000 if label.startswith("drawHappy") else 0), "gasPrice": int(price * 1.2) + 1,
        })
        raw = signed.raw_transaction.hex()
        h = rpc("eth_sendRawTransaction", [raw if raw.startswith("0x") else "0x" + raw])
        log.info("%s sent %s", label, h)
        for _ in range(30):
            time.sleep(2)
            rc = rpc("eth_getTransactionReceipt", [h])
            if rc:
                ok = rc.get("status") == "0x1"
                log.info("%s %s in block %s", label, "ok" if ok else "REVERTED", int(rc["blockNumber"], 16))
                return h if ok else None
        log.warning("%s receipt not seen in 60 s: %s", label, h)
        return h


def step(st, ringer):
    m = read_market()
    now, nxt = m["now"], m["nextOpen"]
    day = dt.datetime.fromtimestamp(now, dt.timezone.utc).strftime("%Y-%m-%d")

    # new schedule seen
    if st.get("announced_open") != nxt and not m["needsBell"]:
        if now < nxt:
            announce(tg_schedule(m['session'], nxt),
                     x_text=x_schedule(m['session'], nxt), st=st)
        st["announced_open"] = nxt
        st["sent"] = []

    sent = set(st.get("sent", []))
    def once(tag, text):
        if tag not in sent:
            announce(text)
            sent.add(tag)
    if not m["open"] and not m["needsBell"]:
        left = nxt - now
        if left <= 3600 and left > 600:
            once("60", tg_hour(m["session"], nxt))
        elif 0 < left <= 600:
            once("10", tg_ten(m["session"]))
    if m["open"]:
        if "open" not in sent:
            announce(tg_open(m['session'], m['end']),
                     x_text=x_open(m['session'], m['end']), st=st)
            sent.add("open")
        if not m["happy"] and HAPPY_FROM <= m["elapsed"] < HAPPY_FROM + HAPPY_SLOTS * HAPPY_LEN:
            slot = (m["elapsed"] - HAPPY_FROM) // HAPPY_LEN
            if st.get("happy_poked") != [m["session"], slot]:
                st["happy_poked"] = [m["session"], slot]
                ringer.send(CFG["hook"], SEL["drawHappy"], f"drawHappy(slot {slot})")
                m = read_market()
        if m["happy"]:
            st["last_happy"] = {str(m["session"]): m["happy"]}
        if m["happy"] and m["happy"] <= m["now"] < m["happy"] + HAPPY_LEN and "happy" not in sent:
            left = max(1, (m["happy"] + HAPPY_LEN - m["now"] + 59) // 60)
            announce(tg_happy(m['session'], left),
                     x_text=x_happy(m['session'], left), st=st)
            sent.add("happy")
        elif m["happy"] and now >= m["happy"] + HAPPY_LEN:
            sent.add("happy")  # missed window (restart): don't announce late
        if st.get("end_seen", {}).get(str(nxt), m["end"]) < m["end"]:
            announce(tg_overtime(m['session'], m['end']))
        st["end_seen"] = {str(nxt): m["end"]}
    if m["needsBell"]:
        once("close", tg_close(m["session"]))
    st["sent"] = sorted(sent)

    # close out the session's fees before the bell, so the next opening's doorbuster batch holds only its own fees
    if CFG.get("locker") and m["needsBell"] and st.get("closing_collect") != nxt:
        st["closing_collect"] = nxt
        ringer.send(CFG["locker"], SEL["collectFees"], "collectFees(close)")

    # closing receipt: noted as due at closing, posted further down once the bell has rung (or after 3 minutes)
    if m["needsBell"] and st.get("receipt_for") != m["session"] and (st.get("receipt_due") or {}).get("n") != m["session"]:
        st["receipt_due"] = {"n": m["session"], "open": nxt, "since": now, "tries": 0}

    # ring the bell
    # two steps: 1) pull (commits to a future block hash), 2) reveal once that block has passed
    if m["needsBell"]:
        rings = st.get("rings", {})
        pending = words(call(SEL["drawBlock"]))[0] != 0
        if rings.get(day, 0) >= MAX_RINGS_PER_DAY:
            log.warning("ring cap reached for %s", day)
        elif not pending and now - st.get("last_ring_try", 0) >= 90:
            st["last_ring_try"] = now
            ringer.ring()  # step 1
        elif pending and words(call(SEL["canReveal"]))[0] and now - st.get("last_reveal_try", 0) >= 15:
            st["last_reveal_try"] = now
            if ringer.ring():  # step 2: draws the next opening
                rings[day] = rings.get(day, 0) + 1
                st["rings"] = {day: rings[day]}

    # settle the guess game of the previous session once its next opening is drawn (whoever rang)
    prev = m["session"] - 1
    if CFG.get("shop") and prev >= 1 and not m["needsBell"] and st.get("settled_for") != prev:
        st["settled_for"] = prev
        ringer.send(CFG["shop"], SEL["settle"] + format(prev, "064x"), f"settle({prev})")

    due = st.get("receipt_due")
    if due and (not m["needsBell"] or now - due["since"] >= 180) and now - due.get("last_try", 0) >= 60:
        due["tries"] += 1
        due["last_try"] = now
        try:
            r = session_receipt(due["open"], ringer.acct.address)
            log.info("receipt %s", r)
            nl = (f"Next: Shop #{m['session']} opens {fmt(m['nextOpen'])}." if not m["needsBell"] and m["nextOpen"] > now
                  else "The next opening is being drawn now.")
            happy = st.get("last_happy", {}).get(str(due["n"]))
            tg, x = receipt_texts(due["n"], r, happy, nl)
            announce(tg, x_text=x, st=st, image=receipt_card(due["n"], r, due["open"], happy, nl))
            st["receipt_for"] = due["n"]
            st.pop("receipt_due", None)
        except Exception as e:  # noqa: BLE001
            log.warning("receipt failed (try %d): %s: %s", due["tries"], type(e).__name__, e)
            if due["tries"] >= 3:
                st["receipt_for"] = due["n"]
                st.pop("receipt_due", None)

    # buyback & burn at random times while the shop is open (locker optional in config)
    locker = CFG.get("locker")
    if locker and m["open"]:
        if st.get("bb_session") != nxt:
            st["bb_session"] = nxt
            st["bb_next"] = nxt + RNG.randint(*BUYBACK_FIRST)
            log.info("first buyback planned %d s after opening", st["bb_next"] - nxt)
        if now >= st["bb_next"] and now < m["end"] - BUYBACK_STOP_BEFORE_END:
            st["bb_next"] = now + RNG.randint(*BUYBACK_GAP)
            if now - st.get("last_collect", 0) >= COLLECT_MIN_GAP:
                st["last_collect"] = now
                ringer.send(locker, SEL["collectFees"], "collectFees")
            vault = words(rpc("eth_call", [{"to": locker, "data": SEL["buybackBalance"]}, "latest"]))[0]
            if vault > 0 and ringer.send(locker, SEL["buyback"], "buyback"):
                log.info("buyback done; vault was %.6f ETH; next in %d s", vault / 1e18, st["bb_next"] - now)

    # gas wallet check, once a day
    if st.get("bal_day") != day:
        st["bal_day"] = day
        bal = ringer.balance()
        log.info("gas balance %.6f ETH", bal / 1e18)
        if bal < LOW_BALANCE_WEI:
            announce(f"⚠️ Bell bot gas is low: {bal/1e18:.6f} ETH at {ringer.acct.address}")
    return m


def main():
    global XP
    once = "--once" in sys.argv
    XP = XPoster()
    if "--x-whoami" in sys.argv:
        print("x configured:", XP.ok)
        if XP.ok:
            print("x whoami:", XP.whoami())
        return
    log.info("x posting: %s", "on" if XP.ok else "off (no x.env)")
    if not CFG.get("hook"):
        log.info("no hook address in config.json yet; waiting")
        if once:
            return
        while not json.load(open(os.path.join(HOME, "config.json"))).get("hook"):
            time.sleep(300)
        os.execv(sys.executable, [sys.executable] + sys.argv)
    ringer = Ringer()
    st = load_state()
    while True:
        m = {}
        try:
            m = step(st, ringer)
            save_state(st)
            log.debug("market %s", m)
        except Exception as e:  # noqa: BLE001
            log.warning("step failed: %s: %s", type(e).__name__, e)
        if once:
            return
        time.sleep(8 if m.get("open") else CFG.get("poll_seconds", 20))  # faster while open: happy hour is a surprise


if __name__ == "__main__":
    main()
