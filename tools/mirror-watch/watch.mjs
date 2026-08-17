#!/usr/bin/env node
/**
 * mirror-watch — a read-only tripwire on the two RETIRED Robinhood Chain mirror collections.
 *
 * ## Why this exists
 *
 * Five mirror NFTs are still outstanding on collections we no longer run, and the Solana cards
 * that backed them are GONE — sold back to Collector Crypt from our own operator wallets and
 * never recorded (audit, 30 Jul 2026). What is owed to those five holders is MONEY, not cards.
 *
 * Two ways that debt can get worse without anyone noticing:
 *
 *   1. `burnForUnwrap` is owner-callable, has no pause and no custody guard. A holder who
 *      clicks Withdraw burns their own mirror on the spot and receives nothing — the relayer
 *      that would have delivered the card is dark, and the card is not ours to deliver. There
 *      is no undo, and no config that makes this safe while the mirrors are live.
 *   2. The DEPLOYED bytecode on both retired collections predates the custody guard in
 *      `burnForSell` (`custodian()` reverts there). So each collection's `operator()` can still
 *      burn ANY live mirror without the holder surrendering it first.
 *
 * The live backend watches neither collection: its MIRROR_NFT_ADDRESS points at the CARDS
 * collection `0x6B223Da6…`, which has never had a single token minted. So today, a burn on
 * either retired collection is completely silent — no relayer, no alert, no record.
 *
 * This process closes that window. It does not and cannot prevent a burn; it guarantees we
 * find out immediately, with the holder, the amount, and the transaction, so the debt can be
 * settled rather than discovered months later.
 *
 * ## Design notes worth keeping
 *
 * - **`ownerOf` is the primary signal, not logs.** The retired collections run older bytecode
 *   than the source tree, so event shapes cannot be assumed from `MirrorNFT.sol`. `ownerOf`
 *   polling is immune to that: a burn makes it revert, a transfer changes the answer. Logs are
 *   fetched only to ATTRIBUTE a change that `ownerOf` already detected. If log fetching breaks
 *   entirely, detection still works — we just lose the "which path" detail.
 *
 * - **Only the exact `ERC721NonexistentToken` selector counts as a burn.** Reporting a burn is
 *   an irreversible-loss claim; an RPC hiccup, a rate limit or a reorg must never produce one.
 *   Every other failure is treated as "unknown, retry", and SUSTAINED failure raises its own
 *   alert — a blind tripwire is itself an incident, and silence must never read as safety.
 *
 * - **The owed amounts are here so the alert is actionable.** An alert that says "token 7 was
 *   burned" makes someone go digging; one that says "$3,400 to 0x6c1D55A9… and there is no
 *   card behind it" does not. Loaded from `owed.json`, which is gitignored — the tool degrades
 *   to "amount unknown" without it rather than refusing to run.
 *
 * Read-only by construction: this process holds no keys and only ever issues `eth_call` and
 * `eth_getLogs`. It cannot move, mint, burn or pay anything.
 */

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------- config

const RPC_URL = process.env.RH_RPC_URL || 'https://rpc.mainnet.chain.robinhood.com'
const STATE_PATH = process.env.MIRROR_WATCH_STATE || join(HERE, 'state.json')
const OWED_PATH = process.env.MIRROR_WATCH_OWED || join(HERE, 'owed.json')
const INTERVAL_MS = Number(process.env.MIRROR_WATCH_INTERVAL_MS || 60_000)
const WEBHOOK = process.env.MIRROR_WATCH_WEBHOOK || ''
/** Consecutive failed polls before we shout that the tripwire is blind. ~5 min at 60s. */
const BLIND_AFTER = Number(process.env.MIRROR_WATCH_BLIND_AFTER || 5)
/**
 * The chain runs at ~10 blocks/s (~864k blocks/day) and its RPC has served a full
 * `0x0 → latest` range in one call, so chunks are generous. They exist as a guard against the
 * RPC growing a range cap later, not because one is known.
 */
const LOG_CHUNK = Number(process.env.MIRROR_WATCH_LOG_CHUNK || 5_000_000)
/** Bounds a single tick's log walk. Deliberately far above one tick's worth of blocks. */
const MAX_LOG_CHUNKS = 200

/**
 * All THREE collections, retired and live.
 *
 * ⚠⚠ The live CARDS collection `0x6B223Da6…762e` used to be excluded here on the grounds that
 * "it has never had a token minted, and the running backend watches it already". Both halves
 * stopped being true and the exclusion went unrevisited:
 *
 *   - It has 13 minted as of 15 Aug 2026, 10 still live.
 *   - The backend's own view of them was DELETED in the 15 Aug database wipe, so nothing else
 *     is watching them at all.
 *
 * The cost of that gap: this service reported `ok — 5 mirror(s) outstanding, all intact` for
 * days while THREE tokens on the live collection were burned (8, 10 and 11) — burns it could
 * not see, on the one collection whose mirrors are unbacked, where a burn destroys somebody's
 * token and returns nothing.
 *
 * ⛔ Do not narrow this list again on the argument that something else is watching. Say what
 * that something is and check it first.
 *
 * Overridable (comma-separated) for tests.
 */
const COLLECTIONS = (
  process.env.MIRROR_WATCH_COLLECTIONS ||
  '0xf059E7d7C4c57b982f266F5BF1063923E486DCda,0xB48f7440f07fD7a2AC2635a9F2564C54a8fB9008,0x6B223Da6b6C895202fA1a5b1218E476D354A762e'
)
  .split(',')
  .map((a) => ({ address: a.trim() }))
  .filter((c) => c.address)

const ZERO = '0x0000000000000000000000000000000000000000'

// Selectors and topics. Verified against the collections' own on-chain history, not just
// against the source tree — the deployed bytecode is older than `MirrorNFT.sol`.
const SEL_OWNER_OF = '0x6352211e' // ownerOf(uint256)
const SEL_NONEXISTENT = '0x7e273289' // ERC721NonexistentToken(uint256) — the ONLY burn proof
const TOPIC_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const TOPIC_UNWRAP = '0xc00afa56692b61f7ceeb3bcbb280a9b9b63a81143e8f010fc3fb9478e954f200'
const TOPIC_BURNED_SELL = '0x6f095686b865a47c84c22acd0fed83af951332adae24e3860e03c8868f8ca6ed'

// ---------------------------------------------------------------- tiny helpers

const hex = (n) => '0x' + BigInt(n).toString(16)
const addrFromTopic = (t) => '0x' + t.slice(26)
const short = (a) => (a && a.length > 12 ? `${a.slice(0, 8)}…${a.slice(-4)}` : a)
const usd = (micro) => `$${(Number(micro) / 1e6).toLocaleString('en-US', { minimumFractionDigits: 2 })}`
const nowIso = () => new Date().toISOString()

const log = (msg) => console.log(`${nowIso()} ${msg}`)
const warn = (msg) => console.error(`${nowIso()} [WARN] ${msg}`)

/** A JSON-RPC error carrying the node's `data` field, which is where revert selectors live. */
class RpcError extends Error {
  constructor(message, data) {
    super(message)
    this.data = data
  }
}

async function rpc(method, params) {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`)
  const body = await res.json()
  if (body.error) throw new RpcError(`${method}: ${body.error.message}`, body.error.data)
  return body.result
}

// ---------------------------------------------------------------- state

function loadJson(path, fallback) {
  if (!existsSync(path)) return fallback
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    warn(`could not parse ${path}: ${err.message}`)
    return fallback
  }
}

/** Write via temp + rename so a crash mid-write cannot leave unreadable state. */
function saveState(state) {
  const tmp = `${STATE_PATH}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2))
  renameSync(tmp, STATE_PATH)
}

const owed = loadJson(OWED_PATH, { tokens: {} })

/** `owed.json` keys are `<collection-lowercase>:<tokenId>`. */
const owedKey = (collection, tokenId) => `${collection.toLowerCase()}:${tokenId}`

function owedFor(collection, tokenId) {
  return owed.tokens?.[owedKey(collection, tokenId)] || null
}

function describeOwed(collection, tokenId) {
  const o = owedFor(collection, tokenId)
  if (!o) return 'amount unknown (owed.json missing this token)'
  return `${usd(o.insuredValueUsdMicros)} — ${o.name}${o.grade ? ` (${o.grade})` : ''}, order ${o.orderId}`
}

/**
 * Is this address one of ours?
 *
 * Decided against the CURRENT holder rather than a static label on the token, because the
 * holder is exactly what changes. The $3,400 Primal Groudon mirror sits in our own retired
 * worker wallet today, so burning it harms nobody outside the project — but the moment it is
 * transferred out it becomes a real customer debt, and the severity has to follow it.
 */
function isOurs(address) {
  if (!address) return false
  return Boolean(owed.ourWallets?.[address.toLowerCase()])
}

function whoIs(address) {
  const label = owed.ourWallets?.[address?.toLowerCase()]
  return label ? `${address} (OURS — ${label})` : address
}

// ---------------------------------------------------------------- chain reads

/** @returns {{status:'held', owner:string} | {status:'burned'} | {status:'unknown', error:string}} */
/**
 * ⚠ Retries transient failures, because ONE of them discards an entire bootstrap.
 *
 * `bootstrap` throws if any owned token reads `unknown`, and that strictness is deliberate —
 * a partial read once let this tool report zero mirrors and zero liability. But the RPC sits
 * behind Cloudflare and rate-limits, and the watch list grew from 5 tokens to 15 on 15 Aug,
 * so a serial burst of reads now meets a 429 often enough to matter. Without a retry, one
 * blip means the bootstrap is thrown away and started again from nothing, every 60s, forever
 * — while systemd still shows the service `active` and nothing is ever watched.
 *
 * ⛔ A revert is NOT retried. `ERC721NonexistentToken` is a final answer about a burned token,
 * and retrying it would turn every burn into three wasted round trips.
 */
async function readOwner(collection, tokenId, attempts = 4) {
  const data = SEL_OWNER_OF + BigInt(tokenId).toString(16).padStart(64, '0')
  let last = 'no attempt made'
  for (let i = 0; i < attempts; i++) {
    try {
      const result = await rpc('eth_call', [{ to: collection, data }, 'latest'])
      if (!result || result === '0x') {
        last = 'empty eth_call result'
      } else {
        return { status: 'held', owner: '0x' + result.slice(26) }
      }
    } catch (err) {
      // A burned token reverts with ERC721NonexistentToken(tokenId). Nothing else may be read
      // as a burn — not a timeout, not a 429, not a node returning a bare "execution reverted".
      if (err instanceof RpcError && typeof err.data === 'string' && err.data.startsWith(SEL_NONEXISTENT)) {
        return { status: 'burned' }
      }
      last = err.message
    }
    // Backoff between attempts, not before the first: 0.5s, 1s, 2s.
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 500 * 2 ** i))
  }
  return { status: 'unknown', error: last }
}

async function getLogsChunked(fromBlock, toBlock) {
  const out = []
  let cursor = BigInt(fromBlock)
  const end = BigInt(toBlock)
  let chunks = 0
  while (cursor <= end && chunks < MAX_LOG_CHUNKS) {
    const chunkEnd = cursor + BigInt(LOG_CHUNK) - 1n > end ? end : cursor + BigInt(LOG_CHUNK) - 1n
    const logs = await rpc('eth_getLogs', [
      {
        fromBlock: hex(cursor),
        toBlock: hex(chunkEnd),
        address: COLLECTIONS.map((c) => c.address),
      },
    ])
    out.push(...logs)
    cursor = chunkEnd + 1n
    chunks += 1
  }
  if (cursor <= end) {
    // Truncation must never be swallowed. An incomplete scan that returns an empty array is
    // indistinguishable from "nothing happened" — the exact shape of a false all-clear.
    throw new Error(`log scan truncated at block ${cursor - 1n} of ${end} after ${chunks} chunks`)
  }
  return out
}

/**
 * Find the events that explain what happened to a token, so an alert can name the PATH
 * (holder withdrawal vs operator burn) rather than just the outcome.
 */
function attribute(logs, collection, tokenId) {
  const want = BigInt(tokenId)
  const mine = logs.filter((l) => l.address.toLowerCase() === collection.toLowerCase())
  const hits = []
  for (const l of mine) {
    const t0 = l.topics[0]
    if (t0 === TOPIC_TRANSFER && l.topics[3] && BigInt(l.topics[3]) === want) {
      const from = addrFromTopic(l.topics[1])
      const to = addrFromTopic(l.topics[2])
      hits.push({
        kind: to === ZERO ? 'burn' : 'transfer',
        from,
        to,
        tx: l.transactionHash,
        block: parseInt(l.blockNumber, 16),
      })
    } else if (t0 === TOPIC_UNWRAP && l.topics[1] && BigInt(l.topics[1]) === want) {
      hits.push({
        kind: 'burnForUnwrap',
        holder: addrFromTopic(l.topics[2]),
        tx: l.transactionHash,
        block: parseInt(l.blockNumber, 16),
      })
    } else if (t0 === TOPIC_BURNED_SELL && l.topics[1] && BigInt(l.topics[1]) === want) {
      // topics: (tokenId, orderId, formerOwner)
      hits.push({
        kind: 'burnForSell',
        formerOwner: l.topics[3] ? addrFromTopic(l.topics[3]) : null,
        tx: l.transactionHash,
        block: parseInt(l.blockNumber, 16),
      })
    }
  }
  return hits
}

// ---------------------------------------------------------------- alerting

async function alert(severity, title, lines) {
  const body = [`[ALERT/${severity}] ${title}`, ...lines.map((l) => `  ${l}`)].join('\n')
  console.error(`${nowIso()} ${body}`)
  if (!WEBHOOK) return
  try {
    await fetch(WEBHOOK, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: `**${severity}: ${title}**\n${lines.join('\n')}` }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    warn(`webhook delivery failed: ${err.message}`)
  }
}

// ---------------------------------------------------------------- bootstrap

/**
 * Build the watch list as the UNION of two independent sources:
 *
 *   1. `owed.json` — the tokens we KNOW are outstanding, recorded from the DB. Watched
 *      unconditionally, with their state read straight from `ownerOf`.
 *   2. Transfer-history discovery — catches any token nobody wrote down.
 *
 * The union matters. An early version derived the watch list from history alone; a truncated
 * scan produced an empty list, and the tool cheerfully reported zero mirrors and zero
 * liability. Seeding from `owed.json` means a discovery failure can only ever ADD blind spots,
 * never create silence about the five tokens we already know are at risk.
 */
async function bootstrap(head) {
  const tokens = {}

  // Source 1: the known-outstanding set. No dependency on log retention at all.
  for (const key of Object.keys(owed.tokens || {})) {
    const [collection, tokenId] = key.split(':')
    const read = await readOwner(collection, tokenId)
    if (read.status === 'unknown') {
      throw new Error(`bootstrap: cannot read owner of ${collection} #${tokenId}: ${read.error}`)
    }
    tokens[key] = {
      collection,
      tokenId,
      owner: read.status === 'held' ? read.owner : ZERO,
      status: read.status,
      source: 'owed.json',
    }
  }
  log(`bootstrap: ${Object.keys(tokens).length} known-outstanding mirror(s) seeded from owed.json`)

  // Source 2: discovery. Best-effort — a failure here must not stop the tripwire arming.
  try {
    const logs = await getLogsChunked(0, head)
    /** @type {Map<string, string>} key -> current owner (ZERO once burned) */
    const owners = new Map()
    const transfers = logs
      .filter((l) => l.topics[0] === TOPIC_TRANSFER && l.topics.length === 4)
      .sort(
        (a, b) =>
          parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16) ||
          parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16),
      )
    for (const l of transfers) {
      const tokenId = BigInt(l.topics[3]).toString()
      owners.set(`${l.address.toLowerCase()}:${tokenId}`, addrFromTopic(l.topics[2]))
    }

    let discovered = 0
    for (const [key, owner] of owners) {
      if (owner === ZERO) continue // burned before we started watching
      if (tokens[key]) continue // already seeded
      const [collection, tokenId] = key.split(':')
      tokens[key] = { collection, tokenId, owner, status: 'held', source: 'discovered' }
      discovered += 1
      await alert('WARN', `Undocumented live mirror — ${collection} #${tokenId}`, [
        `Holder: ${owner}`,
        'This token is live on a retired collection but is NOT in owed.json.',
        'Its liability is unquantified. Reconcile against the DB.',
      ])
    }
    log(`bootstrap: history scan complete — ${discovered} additional live mirror(s) discovered`)
  } catch (err) {
    warn(`bootstrap: history discovery failed (known-outstanding set is still armed): ${err.message}`)
  }

  if (Object.keys(tokens).length === 0) {
    throw new Error('bootstrap: watch list is empty — refusing to run as a silent no-op')
  }
  return tokens
}

// ---------------------------------------------------------------- the tick

/**
 * What the watch list was BUILT FROM: the collections and the owed keys.
 *
 * ⚠⚠ Without this, widening the configuration silently does nothing. `state.tokens` is
 * persisted, the tick only bootstraps `if (!state.tokens)`, and a state file written under the
 * old settings therefore pins the old watch list forever. That is exactly what happened on
 * 15 Aug: the live collection was added and owed.json grew from 5 tokens to 15, the service was
 * restarted, and it went on reporting `ok — 5 mirror(s) outstanding` from stale state, having
 * never re-read either. Config changes must invalidate the state that was derived from them.
 */
function configFingerprint() {
  return JSON.stringify({
    collections: COLLECTIONS.map((c) => c.address.toLowerCase()).sort(),
    owed: Object.keys(owed.tokens || {}).sort(),
  })
}

async function tick(state) {
  const head = Number(await rpc('eth_blockNumber', []))

  /*
   * ⚠⚠ MERGE on a config change, never reset.
   *
   * The first version set `state.tokens = null` here so bootstrap would run again. That
   * discards the last known owner of every token already being watched — which is precisely
   * the state change-detection compares against — so a burn or a transfer that happened across
   * the restart would be adopted as the new baseline and never alerted. The tests caught it:
   * four of them simulate a change by editing the config between runs, and every expected
   * alert vanished.
   *
   * Bootstrapping and then keeping the existing entries gets both: newly configured tokens are
   * picked up, and everything already watched keeps the owner it was last seen with.
   */
  const fp = configFingerprint()
  if (state.tokens && state.configFingerprint !== fp) {
    log('config changed since the watch list was built — adding what is new, keeping what is known')
    const known = state.tokens
    const rebuilt = await bootstrap(head)
    for (const [key, t] of Object.entries(known)) rebuilt[key] = t
    state.tokens = rebuilt
    state.configFingerprint = fp
    saveState(state)
  }

  if (!state.tokens) {
    state.configFingerprint = fp
    state.tokens = await bootstrap(head)
    state.cursorBlock = head
    saveState(state)
    for (const t of Object.values(state.tokens)) {
      log(`watching ${short(t.collection)} #${t.tokenId} held by ${short(t.owner)} — ${describeOwed(t.collection, t.tokenId)}`)
    }
  }

  // 1. Detect. ownerOf per live token — the signal that does not depend on event shapes.
  const changes = []
  let unknowns = 0
  for (const [key, t] of Object.entries(state.tokens)) {
    if (t.status === 'burned') continue // terminal; already alerted
    const read = await readOwner(t.collection, t.tokenId)
    if (read.status === 'unknown') {
      unknowns += 1
      continue
    }
    if (read.status === 'burned') {
      changes.push({ key, token: t, kind: 'burned' })
    } else if (read.owner.toLowerCase() !== t.owner.toLowerCase()) {
      changes.push({ key, token: t, kind: 'moved', newOwner: read.owner })
    }
  }

  // A tripwire that cannot see is an incident in its own right. Alert once per outage, and
  // do NOT advance the cursor — the next healthy tick must still cover this window.
  if (unknowns > 0) {
    state.consecutiveFailures = (state.consecutiveFailures || 0) + 1
    if (state.consecutiveFailures === BLIND_AFTER) {
      await alert('WARN', 'mirror-watch is blind', [
        `${unknowns} token(s) unreadable for ${state.consecutiveFailures} consecutive polls.`,
        `RPC: ${RPC_URL}`,
        'A burn during this window would go undetected until reads recover.',
      ])
    }
    saveState(state)
    return
  }
  if (state.consecutiveFailures >= BLIND_AFTER) {
    await alert('INFO', 'mirror-watch recovered', [`Reads are healthy again after ${state.consecutiveFailures} failed polls.`])
  }
  state.consecutiveFailures = 0

  // 2. Attribute. Only fetch logs when something actually changed.
  if (changes.length > 0) {
    let logs = []
    try {
      logs = await getLogsChunked(state.cursorBlock + 1, head)
    } catch (err) {
      warn(`log attribution failed (detection is unaffected): ${err.message}`)
    }

    for (const change of changes) {
      const { token: t } = change
      const hits = attribute(logs, t.collection, t.tokenId)
      const tx = hits.find((h) => h.kind !== 'transfer')?.tx || hits[0]?.tx || 'unknown'
      const paths = hits.map((h) => h.kind).join(' → ') || 'not seen in the log window'

      if (change.kind === 'burned') {
        const unwrap = hits.find((h) => h.kind === 'burnForUnwrap')
        const cause = unwrap
          ? 'HOLDER withdrawal (burnForUnwrap) — they surrendered the mirror expecting the Solana card'
          : hits.find((h) => h.kind === 'burnForSell')
            ? 'OPERATOR burn (burnForSell) — one of the retired operator keys signed this'
            : 'path unattributed'
        const ours = isOurs(t.owner)
        await alert(ours ? 'WARN' : 'CRITICAL', `Mirror BURNED — ${t.collection} #${t.tokenId}`, [
          `Last known holder: ${whoIs(t.owner)}`,
          `Value: ${describeOwed(t.collection, t.tokenId)}`,
          `Cause: ${cause}`,
          `Events: ${paths}`,
          `Tx: ${tx}`,
          ours
            ? 'Held by one of OUR wallets — no third party is harmed. Records our own claim being destroyed.'
            : 'There is NO underlying card to deliver. This holder must be settled in money.',
        ])
        t.status = 'burned'
        t.burnedAt = nowIso()
        t.burnTx = tx
      } else {
        // A mirror leaving one of our wallets CREATES an external debt that did not exist a
        // block earlier. That is the single most consequential transfer this tool can see.
        const leftUs = isOurs(t.owner) && !isOurs(change.newOwner)
        const cameToUs = !isOurs(t.owner) && isOurs(change.newOwner)
        await alert(leftUs ? 'CRITICAL' : 'INFO', `Mirror CHANGED HANDS — ${t.collection} #${t.tokenId}`, [
          `${whoIs(t.owner)} → ${whoIs(change.newOwner)}`,
          `Value: ${describeOwed(t.collection, t.tokenId)}`,
          `Tx: ${tx}`,
          leftUs
            ? 'This mirror just LEFT our own wallet and is now held by a third party. It is unbacked, so this transfer CREATED a new external liability for its full value.'
            : cameToUs
              ? 'This mirror came back into one of our wallets. The external liability for it is discharged.'
              : 'The party owed has changed. Settle the CURRENT holder, not the original buyer.',
        ])
        t.previousOwners = [...(t.previousOwners || []), { owner: t.owner, until: nowIso() }]
        t.owner = change.newOwner
      }
    }
  }

  state.cursorBlock = head
  state.lastCheckedAt = nowIso()
  saveState(state)

  // Quiet by default: a heartbeat at most hourly, so journald stays readable and the only
  // routine lines are ones a human would actually want to see.
  const live = Object.values(state.tokens).filter((t) => t.status !== 'burned').length
  const lastBeat = state.lastHeartbeatAt ? Date.parse(state.lastHeartbeatAt) : 0
  if (Date.now() - lastBeat > 3_600_000) {
    log(`ok — ${live} mirror(s) outstanding, all intact (block ${head})`)
    state.lastHeartbeatAt = nowIso()
    saveState(state)
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const once = process.argv.includes('--once')
  const status = process.argv.includes('--status')
  const state = loadJson(STATE_PATH, { tokens: null, cursorBlock: 0, consecutiveFailures: 0 })

  if (status) {
    const head = Number(await rpc('eth_blockNumber', []))
    if (!state.tokens) state.tokens = await bootstrap(head)
    console.log(`\nmirror-watch status @ block ${head}\n`)
    let external = 0
    let internal = 0
    for (const t of Object.values(state.tokens)) {
      const read = await readOwner(t.collection, t.tokenId)
      const o = owedFor(t.collection, t.tokenId)
      const value = o ? Number(o.insuredValueUsdMicros) : 0
      const ours = read.status === 'held' && isOurs(read.owner)
      if (read.status === 'held') {
        if (ours) internal += value
        else external += value
      }
      const owner = read.status === 'held' ? whoIs(read.owner) : read.status.toUpperCase()
      console.log(
        `  ${t.collection} #${t.tokenId}  ${read.status.padEnd(7)}  ${(ours ? 'ours    ' : 'EXTERNAL').padEnd(9)} ${owner}\n      ${describeOwed(t.collection, t.tokenId)}`,
      )
    }
    console.log(`\n  EXTERNAL liability (owed to third parties): ${usd(external)}`)
    console.log(`  held in our own wallets (not a debt):       ${usd(internal)}`)
    console.log(`  total unbacked mirrors outstanding:         ${usd(external + internal)}\n`)
    return
  }

  log(`mirror-watch starting — rpc=${RPC_URL} interval=${INTERVAL_MS}ms webhook=${WEBHOOK ? 'set' : 'NOT SET (journald only)'}`)
  if (!existsSync(OWED_PATH)) warn(`${OWED_PATH} missing — alerts will not carry amounts`)

  for (;;) {
    try {
      await tick(state)
    } catch (err) {
      warn(`tick failed: ${err.message}`)
      state.consecutiveFailures = (state.consecutiveFailures || 0) + 1
      if (state.consecutiveFailures === BLIND_AFTER) {
        await alert('WARN', 'mirror-watch is blind', [
          `${state.consecutiveFailures} consecutive failed polls: ${err.message}`,
          'A burn during this window would go undetected until polling recovers.',
        ])
      }
      saveState(state)
    }
    if (once) break
    await new Promise((r) => setTimeout(r, INTERVAL_MS))
  }
}

// Exported for tests. `burnForUnwrap` has never once fired on either retired collection, so
// its decoding cannot be replayed from chain history and is checked against a synthetic log.
export { attribute, isOurs, TOPIC_UNWRAP, TOPIC_TRANSFER, TOPIC_BURNED_SELL }

// Only run the loop when executed directly, so importing for tests does not start polling.
if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`${nowIso()} [FATAL] ${err.stack || err.message}`)
    process.exit(1)
  })
}
