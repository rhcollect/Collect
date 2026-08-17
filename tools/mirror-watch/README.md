# mirror-watch

A read-only tripwire on the two **retired** Robinhood Chain mirror collections.

```
0xf059E7d7C4c57b982f266F5BF1063923E486DCda   (GRAILS)   1 mirror live
0xB48f7440f07fD7a2AC2635a9F2564C54a8fB9008              4 mirrors live
```

It holds no keys, issues only `eth_call` and `eth_getLogs`, and cannot move, mint, burn or pay
anything. It cannot prevent a loss — it guarantees we **find out** about one.

## Why it exists

Five mirror NFTs are still outstanding on collections we no longer run, and the Solana cards
that backed them are gone: sold back to Collector Crypt from our own operator wallets and never
recorded (audit, 30 Jul 2026). What is outstanding is **money, not cards**.

Two ways that can quietly get worse:

1. **`burnForUnwrap` is owner-callable, with no pause and no custody guard.** A holder who
   clicks Withdraw burns their mirror on the spot and receives nothing — the relayer is dark
   and the card is not ours to deliver. No undo.
2. **The deployed bytecode predates the custody guard on `burnForSell`.** `custodian()` reverts
   on both retired collections, so each collection's `operator()` can still burn *any* live
   mirror without the holder surrendering it first.

The live backend watches neither: its `MIRROR_NFT_ADDRESS` is the CARDS collection
`0x6B223Da6…`, which has never had a token minted. So today a burn on either retired collection
is completely silent — no relayer, no alert, no record.

## ⚠ The liability is $161, not $3,561 — a correction to the 30 Jul audit

`0x6c1D55A956251ae0fEEfd2d1061E4C81083c1510` is **our own wallet**: the GRAILS-era
`WORKER_ADDRESS` / `GUARDIAN_ADDRESS` / `TREASURY_ADDRESS`, per
`contracts/.env.grails-retired-20260728`. The audit read it as a customer.

That single wallet holds mirror **#7 — the $3,400 Primal Groudon, 96% of the headline figure**.
Nobody outside the project is owed for it. Real third-party exposure is **$161 across 4 cards**:

| collection | token | holder | value |
|---|---|---|---|
| `0xf059E7d7…` | #2 | `0x507d0ca6…e88e` | $35 |
| `0xB48f7440…` | #1 | `0x1d69cb47…ea9b` | $52 |
| `0xB48f7440…` | #2 | `0x776b1e17…ec10` | $31 |
| `0xB48f7440…` | #8 | `0x48bd302b…50cc` | $43 |
| `0xB48f7440…` | #7 | `0x6c1d55a9…1510` **(ours)** | $3,400 — not a debt |

The underlying Groudon was still sold back to CC unrecorded, so that **asset** is genuinely
gone. It is an internal accounting fact, not something owed to anyone.

## Usage

```bash
node watch.mjs --status    # one-shot: who holds what, and what is actually owed
node watch.mjs --once      # a single poll, alerts included (what the tests drive)
node watch.mjs             # the polling loop (what systemd runs)
node --test test.mjs       # 10 tests, run against the real chain
```

### Configuration

| env | default | notes |
|---|---|---|
| `RH_RPC_URL` | Robinhood public RPC | read-only |
| `MIRROR_WATCH_WEBHOOK` | *(unset)* | **set this.** Discord-shaped `{content}` POST. Unset means journald only, which nobody reads on a normal day |
| `MIRROR_WATCH_STATE` | `./state.json` | last-known holder per token, alert dedup, block cursor |
| `MIRROR_WATCH_OWED` | `./owed.json` | values + our wallet list. Gitignored |
| `MIRROR_WATCH_INTERVAL_MS` | `60000` | chain runs ~10 blocks/s |
| `MIRROR_WATCH_BLIND_AFTER` | `5` | consecutive failed polls before it reports itself blind |
| `MIRROR_WATCH_COLLECTIONS` | the two retired ones | comma-separated; for tests |

### What it alerts on

| event | severity | meaning |
|---|---|---|
| mirror burned, held by a third party | `CRITICAL` | irreversible. They got nothing; settle in money |
| mirror **leaves one of our wallets** | `CRITICAL` | creates an external debt that did not exist a block earlier |
| mirror burned, held by us | `WARN` | our own claim destroyed; nobody harmed |
| unreadable for N consecutive polls | `WARN` | the tripwire is blind — silence must not read as safety |
| live mirror missing from `owed.json` | `WARN` | unquantified liability; reconcile against the DB |
| holder changed (third party → third party) | `INFO` | the payee changed |

## Design decisions worth keeping

- **`ownerOf` is the primary signal, not logs.** The retired collections run *older bytecode
  than anything in git* — every committed version has `custodian`, yet `custodian()` reverts on
  chain, so they were deployed from an uncommitted tree. Event shapes therefore cannot be
  assumed from `MirrorNFT.sol`. `ownerOf` polling is immune: a burn makes it revert, a transfer
  changes the answer. Logs only *attribute* a change already detected.

- **Only the exact `ERC721NonexistentToken` selector (`0x7e273289`) counts as a burn.** A burn
  report is an irreversible-loss claim; a timeout, a 429 or a reorg must never produce one.

- **The watch list is the union of `owed.json` and history discovery.** An earlier version
  derived it from history alone; a truncated scan produced an empty list and the tool reported
  zero mirrors and **zero liability** — a false all-clear, the exact failure it exists to
  prevent. Seeding from the ledger means a discovery failure can only add blind spots, never
  create silence. A truly empty watch list now aborts rather than idling.

- **Severity follows the *current* holder, not a static label.** If the Groudon mirror ever
  leaves our wallet, a $3,400 debt comes into being; the alert has to escalate with it.

- **A blind watcher is an incident.** Sustained read failure alerts on its own.

## Deploying

```bash
./deploy.sh            # install/update, enable, restart
./deploy.sh --status   # what the running service sees
journalctl -u mirror-watch -f
```

Isolated on the box: `/root/mirror-watch`, unit `mirror-watch`, no port, no DB, no keys.
It does not touch `pwa-api`, its data directory, or Caddy.

## What this does not do

It does not settle anyone. Deciding whether and how to pay the four external holders — and
whether to retire the mirrors so the risk stops growing — is a separate, operator decision.
This only makes sure that decision is never made from a position of not knowing.
