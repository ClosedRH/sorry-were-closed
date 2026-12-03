# Known limits and audit notes

## Reviews done (Dec 2026)
- Line-by-line review of all contracts, deploy script, bot and site. Fixed: grindable bell (now commit–reveal), just-in-time liquidity (liquidity sealed after launch), doorbuster fees reaching the regular split when nobody collected during an opening, a fee recipient able to block fee collection, unchecked token transfer, unsafe rendering of chain data on the site.
- Slither (Trail of Bits): remaining results triaged as false positives or the documented items below.
- Random-action fuzzing: 3 seeds × 500 steps, ~98 openings, invariants checked after every step (locked liquidity never changes, router holds nothing, deeds/shop/locker balances match their books, supply never rises, one happy hour per opening, fee ≤ 80%, closed market refuses swaps, next opening 12–24 h after the bell): 0 violations.
- No third-party human audit yet.

## Limits
- **Randomness** is from block hashes. The Robinhood Chain sequencer can influence it. The bell is commit–reveal, so ordinary callers cannot pick outcomes. The happy-hour draw for a 3-minute slot is made by the first transaction in that slot from the previous block's hash; that trader can know a few seconds early.
- **Other pools**: anyone can create a separate ETH/CLOSED pool without this hook and trade it at any hour. Only a transfer-restricted token could prevent that.
- **Size surcharge** applies per transaction; splitting a buy across wallets avoids it. The 2-minute fee decay cannot be avoided.
- **Keeper**: buybacks are executed by the bell bot's wallet (keeper only, max 0.05 ETH per call, 5-minute cooldown, from minute 2). It is trusted to time them randomly; it can only spend the buyback vault on buy-and-burn.
- **Guessing game**: covering all 24 hours with many wallets costs 2.4M CLOSED burned per round.
- **Door notes** are not moderated on-chain.
- **tx.origin** is used only to let the deployer's own transactions add the initial liquidity before the seal.
