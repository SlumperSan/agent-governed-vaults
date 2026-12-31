/**
 * What a signed write's hash does and does not prove. `walletClient.writeContract` resolves the
 * moment the wallet has BROADCAST the transaction; it says nothing about whether it was mined, and
 * nothing about whether it succeeded. A transaction can pass `simulateThenWrite`'s pre-flight and
 * still revert on chain (state moved between the simulation and the block), and a mined revert
 * still pays gas. So a member-facing success line must wait for a receipt and read its `status`.
 *
 * `confirmTx` is the one place that decides it. It has no imports beyond types, so
 * `test/tx-status.test.mjs` runs it directly under `node --test` against a fake client.
 *
 * Four outcomes, and `unconfirmed` is deliberately not `reverted`: a receipt wait that threw
 * (RPC down, wait timed out) is evidence of nothing about the transaction itself, so it must not
 * render as a failure any more than as a success.
 *
 * `replaced` is the wallet's cancel or speed-up. viem's `waitForTransactionReceipt` follows a
 * same-nonce replacement and resolves with the REPLACEMENT's receipt, so a receipt in hand is not
 * proof it belongs to the hash that was waited on. `confirmTx` therefore compares
 * `receipt.transactionHash` to `hash`. A different hash counts as the member's own action only
 * when viem reported `repriced` AND the replacement is demonstrably the same call (same sender,
 * `to`, `value` and `input` as the replaced transaction) AND its hash is the receipt's. A
 * `cancelled` or `replaced` transaction, or a mismatch nothing explains, is `replaced`: the
 * original did not run as sent, so nothing is confirmed.
 *
 * The escrowed balance formatting at the end of this file is here for the same reason `confirmTx`
 * is: no imports, so plain `node --test` runs it.
 */
export type TxOutcome =
  | { readonly state: 'confirmed'; readonly hash: `0x${string}` }
  | { readonly state: 'reverted'; readonly hash: `0x${string}` }
  | { readonly state: 'replaced'; readonly reason: string }
  | { readonly state: 'unconfirmed'; readonly detail: string };

interface TxLike {
  readonly hash: string;
  readonly from?: string;
  readonly to?: string | null;
  readonly value?: bigint;
  readonly input?: string;
}

interface Replacement {
  readonly reason: string;
  readonly replacedTransaction: TxLike;
  readonly transaction: TxLike;
}

interface ReceiptWaiter {
  waitForTransactionReceipt(args: {
    hash: `0x${string}`;
    onReplaced?: (r: Replacement) => void;
  }): Promise<{ readonly status: string; readonly transactionHash: string }>;
}

const same = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/** True only when the replacement is the same call re-sent at a higher price. Not taken from
 * viem's `reason` alone: the fields are compared here. */
function isSameCall(r: Replacement): boolean {
  const o = r.replacedTransaction;
  const n = r.transaction;
  return (
    r.reason === 'repriced' &&
    same(o.from, n.from) &&
    same(o.to, n.to) &&
    o.value === n.value &&
    same(o.input, n.input)
  );
}

export async function confirmTx(client: ReceiptWaiter, hash: `0x${string}`): Promise<TxOutcome> {
  let replacement: Replacement | undefined;
  let receipt: { readonly status: string; readonly transactionHash: string };
  try {
    receipt = await client.waitForTransactionReceipt({ hash, onReplaced: (r) => { replacement = r; } });
  } catch (e) {
    return { state: 'unconfirmed', detail: e instanceof Error ? e.message : String(e) };
  }
  let mined = hash;
  if (!same(receipt.transactionHash, hash)) {
    if (!replacement || !isSameCall(replacement) || !same(replacement.transaction.hash, receipt.transactionHash)) {
      return { state: 'replaced', reason: replacement?.reason ?? 'unknown' };
    }
    mined = receipt.transactionHash as `0x${string}`;
  }
  if (receipt.status === 'success') return { state: 'confirmed', hash: mined };
  if (receipt.status === 'reverted') return { state: 'reverted', hash: mined };
  return { state: 'unconfirmed', detail: `unexpected receipt status '${receipt.status}'` };
}

/** The line shown between "broadcast" and "mined". `label` names the contract call; the pending
 * line never uses the confirmed line's wording. */
export function submittedLine(label: string, hash: string): string {
  return `Submitted, waiting for confirmation. ${label} ${hash}`;
}

/** The line when the wallet replaced the transaction (cancel, or a speed-up that changed the call).
 * The replacement's receipt is not the member's action, so nothing is claimed either way. */
export function replacedLine(label: string, hash: string): string {
  return `The original transaction was replaced from your wallet, so nothing is confirmed for ${label} ${hash}. Check your balance before retrying.`;
}

/** The line for a receipt wait that could not settle. Not a failure claim: the transaction may
 * still be mined, so the member is pointed at the hash rather than told it failed. */
export function unconfirmedLine(label: string, hash: string, detail: string): string {
  return `Could not confirm yet (${detail}). The transaction may still be mined; check ${label} ${hash} before retrying.`;
}

/**
 * Wait for a step that a LATER write depends on (the USDC approval before a deposit) and return the
 * hash that mined. Anything but `confirmed` throws, so the caller stops instead of sending the next
 * write on top of an approval that reverted, was cancelled, or is not known to be mined. Each
 * message says that nothing further was sent, and claims no more than the outcome shows.
 */
export async function requireConfirmed(
  client: ReceiptWaiter,
  hash: `0x${string}`,
  label: string,
  next: string,
): Promise<`0x${string}`> {
  const outcome = await confirmTx(client, hash);
  if (outcome.state === 'confirmed') return outcome.hash;
  if (outcome.state === 'reverted') {
    throw new Error(`The ${label} reverted on chain (${outcome.hash}), so no ${next} was sent. The network fee was still charged.`);
  }
  if (outcome.state === 'replaced') {
    throw new Error(`The ${label} was replaced from your wallet, so nothing is confirmed for ${hash} and no ${next} was sent. Check your wallet before retrying.`);
  }
  throw new Error(`Could not confirm the ${label} yet (${outcome.detail}). No ${next} was sent; check ${hash} before retrying.`);
}

/**
 * Decimals of an escrowed asset. `claimable` is in the token's own base units: 6 for the vault's
 * USDC, and `assetUnit` (10 ** decimals, read from the vault) for a basket leg. `null` when the
 * asset is neither, so the caller shows the raw figure rather than a guessed scale.
 */
export function escrowDecimals(
  asset: string,
  usdc: string | null | undefined,
  basket: readonly { readonly address: string; readonly assetUnit: bigint }[],
): number | null {
  const a = asset.toLowerCase();
  if (usdc && a === usdc.toLowerCase()) return 6;
  const leg = basket.find((l) => l.address.toLowerCase() === a);
  return leg ? leg.assetUnit.toString().length - 1 : null;
}

/** An escrowed balance as both views print it: in the asset's decimals, or raw when unknown. */
export function escrowAmount(
  amount: bigint,
  asset: string,
  usdc: string | null | undefined,
  basket: readonly { readonly address: string; readonly assetUnit: bigint }[],
  format: (value: bigint, decimals: number) => string,
): string {
  const decimals = escrowDecimals(asset, usdc, basket);
  return decimals === null ? amount.toString() : format(amount, decimals);
}
