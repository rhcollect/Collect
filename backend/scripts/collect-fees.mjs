/**
 * Collect this project's Pons **V1** LP fees.
 *
 *   node scripts/collect-fees.mjs                 # read-only: what is owed, and who may claim it
 *   PONS_FEE_KEY=0x… node scripts/collect-fees.mjs --send
 *
 * Read-only by default on purpose. `collectFees` is nonpayable and has no view twin, so the only
 * way to learn what is owed is to SIMULATE the very call that would move the money — one typo
 * away from being the real thing. The default has to be the harmless half.
 *
 * ## What this is collecting
 *
 * The token launched on Pons V1, which has no bonding curve and no creator tax: the whole supply
 * went into a Uniswap V3 position paired against WETH, and the locker owns that position. What
 * accrues is ordinary LP fees, in BOTH sides of the pair — so part of the revenue arrives as the
 * project token and part as WETH. Neither leg is bought; both are paid by people trading.
 *
 * ## ⚠ This does not touch the gacha's money
 *
 * Pack sales, the escrow and the fulfilment wallets are a different system entirely. This script
 * reads one Pons contract and moves the LP fee position, nothing else. It is safe to run while
 * the fulfilment worker is paused, and running it does not unpause anything.
 */

import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  defineChain,
  formatEther,
  isAddress,
  getAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.RPC_URL ?? "https://rpc.mainnet.chain.robinhood.com";
const SEND = process.argv.includes("--send");
const KEY = process.env.PONS_FEE_KEY;

/**
 * The token, overridable so a relaunch does not need a code change.
 *
 * ⚠ This is the Pons V1 launch on Robinhood Chain. $GRAILS 0x825c88f4… is a different, retired
 * flap.sh token on BNB Chain with no code on this chain — pointing this script at it would read
 * zero forever rather than failing, which is the trap the frontend env file also warns about.
 */
const TOKEN = getAddress(
  process.env.PONS_TOKEN ?? "0x4eDf8557a7792F2E2970925C0F83dcA8Af2DC74c",
);

const PONS_V1 = {
  factory: "0xA5aAb3F0c6EeadF30Ef1D3Eb997108E976351feB",
  /** PonsLaunchLocker. V1 fee routing and collection live here, NOT on the factory. */
  locker: "0x736D76699C26D0d966744cAe304C000d471f7F35",
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
};

const ZERO = "0x0000000000000000000000000000000000000000";

const FACTORY_ABI = parseAbi([
  "function getLaunchedToken(address token) view returns ((address token,address deployer,address pairedToken,address positionManager,uint256 positionId,uint256 dexId,uint256 launchConfigId,uint256 restrictionsEndBlock,uint256 supply,bool isToken0,uint24 poolFee,bool exists,uint256 initialBuyAmount) info)",
]);

const LOCKER_ABI = parseAbi([
  "function collectFees(address token) returns (uint256 amount0, uint256 amount1)",
  "function feeRedirects(address token) view returns (address recipient)",
  "function tokenProtocolFeeShares(address token) view returns (uint256)",
  "error NoFeesToCollect()",
  "error NotAuthorized()",
]);

const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function symbol() view returns (string)",
]);

const chain = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const pub = createPublicClient({ chain, transport: http(RPC) });

const launch = await pub.readContract({
  address: PONS_V1.factory,
  abi: FACTORY_ABI,
  functionName: "getLaunchedToken",
  args: [TOKEN],
});

if (!launch.exists) {
  console.error(`\n${TOKEN} is not a Pons V1 launch. If it went out on V2, this is the wrong script.\n`);
  process.exit(2);
}

const [redirect, protocolShare] = await Promise.all([
  pub.readContract({ address: PONS_V1.locker, abi: LOCKER_ABI, functionName: "feeRedirects", args: [TOKEN] }),
  pub.readContract({ address: PONS_V1.locker, abi: LOCKER_ABI, functionName: "tokenProtocolFeeShares", args: [TOKEN] }),
]);

/**
 * ⚠⚠ `feeRedirects` is an OVERRIDE, not the destination. It reads zero unless somebody explicitly
 * redirected this token, and the locker then falls back to the DEPLOYER. Believing the zero would
 * report "no fee wallet" for the ordinary case, including a launch whose deployer is already the
 * intended recipient.
 */
const recipient = getAddress(redirect === ZERO ? launch.deployer : redirect);

const symbol = await pub
  .readContract({ address: TOKEN, abi: ERC20_ABI, functionName: "symbol" })
  .catch(() => "TOKEN");

console.log(`\nPons V1 launch`);
console.log("─".repeat(68));
console.log(`  Token          ${TOKEN}  ($${symbol})`);
console.log(
  `  Paired with    ${launch.pairedToken}${launch.pairedToken.toLowerCase() === PONS_V1.weth.toLowerCase() ? "  (WETH)" : ""}`,
);
console.log(
  `  Pool fee       ${Number(launch.poolFee) / 10_000}%   protocol keeps ${Number(protocolShare)}%, you get ${100 - Number(protocolShare)}%`,
);
console.log(
  `  Fees go to     ${recipient}${redirect === ZERO ? "  (the deployer, no redirect set)" : "  (redirected)"}`,
);

/**
 * ⭐ Simulated, because there is no view function.
 *
 * ⚠⚠ Two reverts mean opposite things and collapsing them loses real information.
 *   NoFeesToCollect  — zero accrued, and completely normal.
 *   NotAuthorized    — we asked as the wrong wallet, so the amount is UNKNOWN, not zero.
 */
let amount0, amount1;
try {
  const { result } = await pub.simulateContract({
    address: PONS_V1.locker,
    abi: LOCKER_ABI,
    functionName: "collectFees",
    args: [TOKEN],
    account: recipient,
  });
  [amount0, amount1] = result;
} catch (err) {
  const msg = err.shortMessage ?? err.message ?? "";
  if (/NoFeesToCollect/.test(msg)) {
    console.log(`\nNothing has accrued. Fees build as $${symbol} trades.\n`);
    process.exit(0);
  }
  if (/NotAuthorized/.test(msg)) {
    console.error(`\nThe locker refused a simulation as ${recipient}, its own named recipient.`);
    console.error(`That is a misconfiguration, not an empty position. Amount unknown.\n`);
    process.exit(2);
  }
  console.error(`\nCould not simulate the collection: ${msg}\n`);
  process.exit(2);
}

/**
 * ⚠⚠ Which leg is which follows ADDRESS ORDERING in the pool, not which asset we care about.
 * `isToken0` comes off the launch record rather than being assumed.
 */
const tokenOut = launch.isToken0 ? amount0 : amount1;
const wethOut = launch.isToken0 ? amount1 : amount0;

const units = (v) => (Number(v) / 1e18).toLocaleString("en-US", { maximumFractionDigits: 4 });

console.log(`\nWaiting to be collected`);
console.log("─".repeat(68));
console.log(`  WETH     ${formatEther(wethOut)}`);
console.log(`  ${symbol.padEnd(8)} ${units(tokenOut)}`);

/**
 * Gas is checked because this chain's operator wallets were swept to zero on 12 Aug 2026, and a
 * claim signed from a wallet with no ETH fails at broadcast having reported healthy fees a line
 * earlier. Cheaper to say so before the key is even loaded.
 */
const gas = await pub.getBalance({ address: recipient });
console.log(`\n  Gas in ${recipient}`);
console.log(`  ${formatEther(gas)} ETH${gas === 0n ? "   🔴 EMPTY — fund this wallet before claiming" : ""}`);

if (!SEND) {
  console.log(`\nTo collect`);
  console.log("─".repeat(68));
  console.log(`  Call  collectFees(${TOKEN})`);
  console.log(`  On    ${PONS_V1.locker}`);
  console.log(`  From  the owner, the deployer, or ${recipient}`);
  console.log(`\n  ⭐ The money goes to ${recipient} regardless of which of those signs it.`);
  console.log(`     Both legs land there in one transaction; there is no second claim step.`);
  console.log(`\n  Re-run with PONS_FEE_KEY set and --send to have this script do it.\n`);
  process.exit(0);
}

if (!KEY) {
  console.error("\n--send needs PONS_FEE_KEY. There is nothing to sign with.\n");
  process.exit(2);
}

const account = privateKeyToAccount(KEY);
const wallet = createWalletClient({ account, chain, transport: http(RPC) });

/*
  Checked before sending rather than trusted: a key for the wrong wallet reverts NotAuthorized
  and burns gas, and on a chain where these wallets are routinely swept and refunded, the wrong
  key is a likelier mistake than the wrong contract.
*/
if (account.address.toLowerCase() !== recipient.toLowerCase()) {
  const authorised =
    account.address.toLowerCase() === launch.deployer.toLowerCase();
  if (!authorised) {
    console.error(`\nPONS_FEE_KEY is ${account.address}, which is neither ${recipient} nor the`);
    console.error(`deployer. The locker would refuse it. Nothing sent.\n`);
    process.exit(2);
  }
  console.log(`\n  Signing as the deployer ${account.address}; the money still goes to ${recipient}.`);
}

const before = await pub.readContract({ address: TOKEN, abi: ERC20_ABI, functionName: "balanceOf", args: [recipient] });

console.log(`\nSending`);
console.log("─".repeat(68));

const hash = await wallet.writeContract({
  address: PONS_V1.locker,
  abi: LOCKER_ABI,
  functionName: "collectFees",
  args: [TOKEN],
});
const receipt = await pub.waitForTransactionReceipt({ hash });

if (receipt.status !== "success") {
  console.error(`  🔴 reverted  ${hash}\n`);
  process.exit(1);
}

const after = await pub.readContract({ address: TOKEN, abi: ERC20_ABI, functionName: "balanceOf", args: [recipient] });

console.log(`  collected  ${hash}`);
console.log(`  ${symbol} in ${recipient}: ${units(before)} → ${units(after)}`);
console.log(`\n  The WETH leg landed in the same wallet as an ERC-20, not as native ETH.\n`);
