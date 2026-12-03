# Sorry We're Closed ($CLOSED)

A memecoin on Robinhood Chain that trades for **one random hour a day**. The rest of the time, every buy and sell is refused by the pool itself.

Site: https://sorrywereclosed.xyz · X: [@ClosedRH](https://x.com/ClosedRH)

Everything that matters is enforced by the contracts in `contracts/src`. Nobody, the team included, can change the hours, the fees, or the locked liquidity after deployment. There is no owner and nothing is upgradeable.

## How it works

| Rule | Where |
|---|---|
| The pool (Uniswap v4, ETH/CLOSED) only allows swaps for 60 minutes per opening. | `RandomBellHook._beforeSwap` |
| After closing, anyone rings the bell in two steps: the first call commits to a future block, the second uses that block's hash to draw the next opening 12–24 hours after the first call. Nobody can pick the outcome by choosing when to call. | `RandomBellHook.ringBell` |
| The fee starts at 80% at the bell and falls to 1% over two minutes (quadratic). Buys over the size limit pay up to +10 points per extra multiple during the first five minutes (80% cap). | `timeFee`, `sizeSurcharge` |
| Once per opening, between minute 10 and 50, a surprise 3-minute happy hour drops the fee to 0%. It is drawn on the spot, slot by slot, and is never known in advance. | `drawHappy` |
| All 1,000,000,000 CLOSED went into one single-sided LP position at launch. The position NFT sits in a locker with no function to remove liquidity or move the NFT. | `ClosedLpLocker` |
| After launch, adding liquidity to the pool is sealed for everyone (prevents just-in-time liquidity from taking holders' fees). | `sealLiquidity`, `_beforeAddLiquidity` |
| Fees from the first two minutes of each opening go 100% to holders: ETH to buyback and burn, CLOSED burned. | `collectFees` |
| Regular 1% fees paid in ETH: 50% development fund, 20% buyback and burn, 20% tips and guessing pot, 10% hour deeds. Fees paid in CLOSED: 100% burned (the team never receives CLOSED). | `_split` |

### Utilities
- **Overtime** — burn CLOSED to extend the opening by 5 minutes (cost doubles, max 6). `RandomBellHook.buyOvertime`
- **Guess the next opening** — burn 100,000 CLOSED to pick the UTC hour; winners split the pot. `ClosedShop.guess/settle/claim`
- **Ring the bell** — tip for whoever completes the draw. `ClosedShop.ringAndTip`
- **Regulars** — soulbound badges for check-in streaks. `ClosedShop.checkIn`
- **Door notes** — burn CLOSED to tape one line to the door for an opening. `DoorNotes`
- **Hour deeds** — 24 NFTs, one per UTC hour, earning 10% of regular fees of openings in that hour; anyone can take one by burning its price (1.2× last paid, halving weekly). `HourDeeds`
- **Register** — the site's swap contract; holds nothing. `ClosedRouter`

## Repository

| Folder | Contents |
|---|---|
| `contracts/` | Solidity sources, deploy script, tests (unit, integration on the real v4 PoolManager/PositionManager/Permit2, random-action fuzzing) |
| `bot/` | The bell bot: rings the bell, runs keeper buybacks, draws the happy hour on time, posts to Telegram and X. Secrets are never in this repo. |
| `site/` | The website (one HTML file) |
| `privy-bridge/` | Source of the email/wallet login bundle used by the site |
| `docs/` | Audit notes and known limits |

## Running the tests

```bash
cd contracts
git submodule update --init --recursive
npm install
npx hardhat run test/bell.test.js     # hook
npx hardhat run test/locker.test.js   # locker, shop, deeds, notes, router
SEED=7 STEPS=500 npx hardhat run test/fuzz.test.js   # random actions + invariants
node test/selcheck.js                 # bot/site selectors match the ABIs
```

## Deploying

`contracts/script/Deploy.s.sol` (Foundry). It deploys token, hook (address mined with CREATE2), pool, shop, deeds, notes, locker and router, mints the whole supply into the locked LP, seals liquidity and burns rounding dust. Required env vars are listed at the top of the script.


## Deployed on Robinhood Chain (chain id 4663)

| Contract | Address |
|---|---|
| CLOSED token | `0xC5d576E656ae3347Da7352D9832b098B990c0F75` |
| RandomBellHook | `0xF08C33803d7718B5a578F8AC4383aEd9E348e880` |
| ClosedLpLocker | `0x95b897D89ef49B7Be669A25A54CE1f79bc7F1dB1` |
| ClosedShop | `0xF74987Da50294435a80291c439d70827592bFC47` |
| HourDeeds | `0x3aD6634f9FB1B8A429782e0823770dE61b50d469` |
| DoorNotes | `0x93C396FA793A930a0C700449Bad634e17a5E9d20` |
| ClosedRouter (the site's register) | `0xa59952fDefa89f24Bc9d581b648D7fb643888ac4` |
| Development fund (fee recipient) | `0x1e473dEa61AC0c09cD50079791ff3DB9b2ffA2Fe` |
| Bell bot (keeper, gas only) | `0x68A91186BdEA663783Bcc552659ffAAc6fB4F20b` |

- Liquidity: Uniswap v4 position NFT #4416049, held and locked by ClosedLpLocker; the pool is sealed.
- All seven contracts are verified as exact matches on Sourcify: `https://repo.sourcify.dev/4663/<address>`.
- The deploy script's `lock` step used the LP NFT id from its simulation, and other mints landed first, so that one transaction reverted. The last four steps (lock #4416049, seal, router, dust burn) were then sent by hand from the deployer. All of it is on chain.

## Known limits

See `docs/known-limits.md`. In short: randomness comes from block hashes (the chain's sequencer can influence it); a separate pool without this hook could trade at any hour; the keeper bot is trusted for buyback timing.

Not financial advice. It's a door sign.
