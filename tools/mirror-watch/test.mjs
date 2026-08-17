#!/usr/bin/env node
/**
 * Tests for mirror-watch, run against the REAL Robinhood Chain (all reads, no keys).
 *
 * The tool's whole value is the alert it fires on a day nobody is looking, so the tests drive
 * the detection paths rather than the happy-path status view:
 *
 *   - a burn is detected and correctly attributed, replayed against a mirror that genuinely
 *     was burned on chain (B48f #3), so the topic table is checked against the DEPLOYED
 *     bytecode rather than against `MirrorNFT.sol`, which is newer than what is deployed;
 *   - a change of holder is detected and reported as a change of PAYEE;
 *   - a dead RPC never produces a burn claim, and eventually reports itself blind.
 *
 * Run: node --test tools/mirror-watch/
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { attribute, isOurs, TOPIC_UNWRAP, TOPIC_TRANSFER } from './watch.mjs'

const run = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const WATCH = join(HERE, 'watch.mjs')

const B48F = '0xb48f7440f07fd7a2ac2635a9f2564c54a8fb9008'
/** Burned for real on 27 Jul 2026 at block 20007539, via the operator sell-back path. */
const BURNED_TOKEN = '3'
const BURNED_TOKEN_LAST_HOLDER = '0x6c1d55a956251ae0feefd2d1061e4c81083c1510'
/** Live, held by 0x1d69cb47… — one of the five outstanding mirrors. */
const LIVE_TOKEN = '1'

function fixture({ tokens, state, ourWallets = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'mirror-watch-test-'))
  const owedPath = join(dir, 'owed.json')
  const statePath = join(dir, 'state.json')
  writeFileSync(owedPath, JSON.stringify({ tokens, ourWallets }))
  if (state) writeFileSync(statePath, JSON.stringify(state))
  return { owedPath, statePath }
}

async function watch(env, { expectFailure = false } = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [WATCH, '--once'], {
      env: { ...process.env, ...env },
      timeout: 120_000,
    })
    return stdout + stderr
  } catch (err) {
    if (!expectFailure) throw err
    return (err.stdout || '') + (err.stderr || '')
  }
}

test('detects a burn and attributes it to the operator sell-back path', async () => {
  // Replays a real burn: the state file claims the token is still held, as it would have been
  // one tick before the burn landed, and the cursor sits just before the burn block.
  const { owedPath, statePath } = fixture({
    tokens: {
      [`${B48F}:${BURNED_TOKEN}`]: {
        orderId: 5,
        name: 'Test Card',
        grade: 'PSA 10',
        insuredValueUsdMicros: '1234000000',
      },
    },
    state: {
      tokens: {
        [`${B48F}:${BURNED_TOKEN}`]: {
          collection: B48F,
          tokenId: BURNED_TOKEN,
          owner: BURNED_TOKEN_LAST_HOLDER,
          status: 'held',
        },
      },
      cursorBlock: 20_007_000, // burn is at 20,007,539
      consecutiveFailures: 0,
    },
  })

  const out = await watch({ MIRROR_WATCH_OWED: owedPath, MIRROR_WATCH_STATE: statePath })

  assert.match(out, /ALERT\/CRITICAL/, 'a burn must alert at CRITICAL')
  assert.match(out, /Mirror BURNED/)
  assert.match(out, new RegExp(`#${BURNED_TOKEN}`))
  assert.match(out, /burnForSell/, 'must attribute the burn to the operator path')
  assert.match(out, /OPERATOR burn/)
  assert.match(out, /\$1,234\.00/, 'the alert must carry what the token is worth')
  assert.match(out, /0x[0-9a-f]{64}/, 'the alert must carry the burn transaction hash')
  assert.match(out, /settled in money/, 'the alert must say there is no card to deliver')
})

test('a burned token is terminal — it does not re-alert on the next tick', async () => {
  const { owedPath, statePath } = fixture({
    tokens: {
      [`${B48F}:${BURNED_TOKEN}`]: { orderId: 5, name: 'Test Card', insuredValueUsdMicros: '1000000' },
    },
    state: {
      tokens: {
        [`${B48F}:${BURNED_TOKEN}`]: {
          collection: B48F,
          tokenId: BURNED_TOKEN,
          owner: BURNED_TOKEN_LAST_HOLDER,
          status: 'burned',
          burnedAt: '2026-07-27T00:00:00.000Z',
        },
      },
      cursorBlock: 20_007_000,
      consecutiveFailures: 0,
    },
  })

  const out = await watch({ MIRROR_WATCH_OWED: owedPath, MIRROR_WATCH_STATE: statePath })
  assert.doesNotMatch(out, /Mirror BURNED/, 'an already-alerted burn must stay quiet')
})

test('detects a change of holder and names it a change of payee', async () => {
  // The recorded owner is deliberately wrong, which is what a transfer looks like on the tick
  // after it lands.
  const stale = '0x000000000000000000000000000000000000dead'
  const { owedPath, statePath } = fixture({
    tokens: {
      [`${B48F}:${LIVE_TOKEN}`]: { orderId: 3, name: 'Test Card', insuredValueUsdMicros: '52000000' },
    },
    state: {
      tokens: {
        [`${B48F}:${LIVE_TOKEN}`]: { collection: B48F, tokenId: LIVE_TOKEN, owner: stale, status: 'held' },
      },
      cursorBlock: 24_000_000,
      consecutiveFailures: 0,
    },
  })

  const out = await watch({ MIRROR_WATCH_OWED: owedPath, MIRROR_WATCH_STATE: statePath })
  assert.match(out, /Mirror CHANGED HANDS/)
  assert.match(out, /Settle the CURRENT holder/)
  assert.doesNotMatch(out, /Mirror BURNED/, 'a transfer must never be reported as a burn')
})

test('a dead RPC reports itself blind and never claims a burn', async () => {
  const { owedPath, statePath } = fixture({
    tokens: {
      [`${B48F}:${LIVE_TOKEN}`]: { orderId: 3, name: 'Test Card', insuredValueUsdMicros: '52000000' },
    },
    state: {
      tokens: {
        [`${B48F}:${LIVE_TOKEN}`]: {
          collection: B48F,
          tokenId: LIVE_TOKEN,
          owner: '0x1d69cb4767b2d5bd9c215e8d0c231a5ad24eea9b',
          status: 'held',
        },
      },
      cursorBlock: 24_000_000,
      consecutiveFailures: 0,
    },
  })

  const out = await watch({
    MIRROR_WATCH_OWED: owedPath,
    MIRROR_WATCH_STATE: statePath,
    RH_RPC_URL: 'http://127.0.0.1:9/dead',
    MIRROR_WATCH_BLIND_AFTER: '1',
  })

  assert.doesNotMatch(out, /Mirror BURNED/, 'an unreachable node must NEVER read as a burn')
  assert.match(out, /mirror-watch is blind/, 'sustained read failure is itself an alert')
})

test('an empty owed.json still arms the tripwire, via discovery', async () => {
  // The two sources are independent on purpose. Losing the ledger must cost us the AMOUNTS,
  // never the watching.
  const { owedPath, statePath } = fixture({ tokens: {} })
  const out = await watch({ MIRROR_WATCH_OWED: owedPath, MIRROR_WATCH_STATE: statePath })

  assert.match(out, /5 additional live mirror\(s\) discovered/, 'discovery must find all five')
  assert.match(out, /Undocumented live mirror/, 'an unledgered mirror must be flagged')
  assert.match(out, /5 mirror\(s\) outstanding, all intact/)
})

test('decodes the holder-withdrawal path, which has never fired on chain', async () => {
  // burnForUnwrap is the reason this tool exists and the one path with no on-chain precedent
  // to replay, so its decoding is checked directly. The signature is identical in every commit
  // that has ever touched MirrorNFT.sol, and BurnedForSell — from the same unchanged block of
  // code — decodes real logs correctly, which is what makes this hash trustworthy.
  const tokenId = 7n
  const holder = '0x6c1d55a956251ae0feefd2d1061e4c81083c1510'
  const pad = (v) => '0x' + v.toString(16).padStart(64, '0')
  const logs = [
    {
      address: B48F,
      topics: [TOPIC_UNWRAP, pad(tokenId), '0x' + '0'.repeat(24) + holder.slice(2)],
      blockNumber: '0x1000',
      transactionHash: '0x' + 'ab'.repeat(32),
    },
    {
      address: B48F,
      topics: [TOPIC_TRANSFER, '0x' + '0'.repeat(24) + holder.slice(2), '0x' + '0'.repeat(64), pad(tokenId)],
      blockNumber: '0x1000',
      transactionHash: '0x' + 'ab'.repeat(32),
    },
  ]

  const hits = attribute(logs, B48F, String(tokenId))
  const kinds = hits.map((h) => h.kind)
  assert.ok(kinds.includes('burnForUnwrap'), 'the withdrawal path must be recognised')
  assert.ok(kinds.includes('burn'), 'the accompanying Transfer-to-zero must read as a burn')
  assert.equal(hits.find((h) => h.kind === 'burnForUnwrap').holder, holder)

  // And it must not attribute another token's events to this one.
  assert.equal(attribute(logs, B48F, '999').length, 0)
})

test('classifies holders by whether the wallet is ours', () => {
  assert.equal(isOurs('0x6c1D55A956251ae0fEEfd2d1061E4C81083c1510'), true, 'retired worker is ours')
  assert.equal(isOurs('0x6c1d55a956251ae0feefd2d1061e4c81083c1510'), true, 'case must not matter')
  assert.equal(isOurs('0x1d69Cb4767b2D5bD9c215E8D0C231a5ad24eEa9B'), false, 'a customer is not ours')
  assert.equal(isOurs(null), false)
})

test('a burn of a mirror in our own wallet is not a customer incident', async () => {
  const { owedPath, statePath } = fixture({
    tokens: {
      [`${B48F}:${BURNED_TOKEN}`]: { orderId: 5, name: 'Test Card', insuredValueUsdMicros: '3400000000' },
    },
    ourWallets: { [BURNED_TOKEN_LAST_HOLDER]: 'retired worker' },
    state: {
      tokens: {
        [`${B48F}:${BURNED_TOKEN}`]: {
          collection: B48F,
          tokenId: BURNED_TOKEN,
          owner: BURNED_TOKEN_LAST_HOLDER,
          status: 'held',
        },
      },
      cursorBlock: 20_007_000,
      consecutiveFailures: 0,
    },
  })

  const out = await watch({ MIRROR_WATCH_OWED: owedPath, MIRROR_WATCH_STATE: statePath })
  assert.match(out, /Mirror BURNED/)
  assert.match(out, /ALERT\/WARN/, 'our own wallet burning is WARN, not CRITICAL')
  assert.doesNotMatch(out, /ALERT\/CRITICAL/)
  assert.match(out, /no third party is harmed/)
})

test('a mirror leaving one of our wallets is reported as a NEW external liability', async () => {
  // The $3,400 Groudon mirror sits in our own wallet. If it is ever transferred out, a debt
  // that did not exist a block earlier comes into being — the most consequential transfer here.
  const ourWallet = '0x6c1d55a956251ae0feefd2d1061e4c81083c1510'
  const { owedPath, statePath } = fixture({
    tokens: {
      [`${B48F}:${LIVE_TOKEN}`]: { orderId: 3, name: 'Test Card', insuredValueUsdMicros: '3400000000' },
    },
    ourWallets: { [ourWallet]: 'GRAILS-era worker' },
    // Token 1 is really held by 0x1d69cb47…, an outside address. Recording it as ours makes
    // this tick look exactly like the moment it left our custody.
    state: {
      tokens: {
        [`${B48F}:${LIVE_TOKEN}`]: { collection: B48F, tokenId: LIVE_TOKEN, owner: ourWallet, status: 'held' },
      },
      cursorBlock: 24_000_000,
      consecutiveFailures: 0,
    },
  })

  const out = await watch({ MIRROR_WATCH_OWED: owedPath, MIRROR_WATCH_STATE: statePath })
  assert.match(out, /ALERT\/CRITICAL/, 'a mirror leaving our wallet must be CRITICAL')
  assert.match(out, /CREATED a new external liability/)
  assert.match(out, /\$3,400\.00/)
})

test('refuses to run as a silent no-op when it has nothing to watch', async () => {
  // The CARDS collection has never had a single token minted, so both sources come back empty
  // — the one case where idling quietly would be indistinguishable from working.
  const { owedPath, statePath } = fixture({ tokens: {} })
  const out = await watch(
    {
      MIRROR_WATCH_OWED: owedPath,
      MIRROR_WATCH_STATE: statePath,
      // ⚠ NOT the CARDS collection any more. This test needs a collection with genuinely no
      // mints, and 0x6B223Da6…762e stopped being one — it has 10 live tokens, so the watch
      // list is correctly non-empty and this assertion failed for the right reason.
      MIRROR_WATCH_COLLECTIONS: '0x000000000000000000000000000000000000dEaD',
    },
    { expectFailure: true },
  )
  assert.match(out, /watch list is empty/, 'an empty watch list must fail loudly, not idle quietly')
})
