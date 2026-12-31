// @ts-check
/**
 * Three ways this surface could mislead a depositor: a decimal comma parsed as a thousands
 * separator, an escrowed balance printed in base units, and balances left as they were before a
 * transaction. The components are SOURCE GUARDS: no JSX/TSX loader in `node --test`.
 */
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatUnits, parseUnits } from '../../web/src/format.mjs';

const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

test('amount input: a comma that is not a thousands separator is refused, never dropped', async () => {
  const { groupedCommasOnly } = await import('../src/lib/amount-input.ts');
  const parse = groupedCommasOnly(parseUnits);
  for (const bad of ['1,5', '0,5', '0,500', '1.000,5', '12,34', '1,00', ',5', '1,0000']) {
    assert.equal(parse(bad, 6).ok, false, `'${bad}' was accepted`);
  }
  for (const [good, value] of /** @type {const} */ ([
    ['1,000', 1_000_000_000n], ['1,234,567.5', 1_234_567_500_000n], [' 1.5 ', 1_500_000n], ['1000', 1_000_000_000n],
  ])) {
    assert.deepEqual(parse(good, 6), { ok: true, value }, `'${good}' was not parsed`);
  }
});

test('amount input: the components get parseUnits through the guard', () => {
  assert.match(src('lib/atlas.ts'), /export const parseUnits = groupedCommasOnly\(parseExactUnits\);/);
});

test('escrowed balance: scaled by the asset decimals, not printed in base units', async () => {
  const { escrowDecimals } = await import('../src/lib/escrow-amount.ts');
  const usdc = '0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa';
  const btc = '0xbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBB';
  const basket = [{ address: btc, assetUnit: 100_000_000n }];
  assert.equal(escrowDecimals(usdc.toLowerCase(), usdc, basket), 6);
  assert.equal(escrowDecimals(btc.toLowerCase(), usdc, basket), 8);
  assert.equal(escrowDecimals('0x' + 'c'.repeat(40), usdc, basket), null);
  assert.equal(formatUnits(1_500_000n, 6), '1.50');
});

test('escrowed balance: the printed figure is scaled, and raw only for an unknown asset', async () => {
  const { escrowAmount } = await import('../src/lib/escrow-amount.ts');
  const usdc = '0x' + 'a'.repeat(40);
  assert.equal(escrowAmount(1_500_000n, usdc, usdc, [], formatUnits), '1.50');
  assert.equal(escrowAmount(1_500_000n, '0x' + 'c'.repeat(40), usdc, [], formatUnits), '1500000');
});

// The source guards below pin how the components call the plain functions. They render nothing.
test('escrowed balance: both places that show one print it through escrowAmount', () => {
  const claims = src('components/EscrowClaims.tsx');
  assert.ok(claims.includes('<td className="num">{escrowAmount(c.amount, c.asset, usdc, vault.basket, formatUnits)}</td>'));
  const tab = src('components/ContractTab.tsx');
  assert.ok(tab.includes('({escrowAmount(c.amount, c.asset, addrs?.usdc, vault.basket, formatUnits)})'));
  for (const s of [claims, tab]) assert.doesNotMatch(s, /c\.amount\.toString\(\)|String\(c\.amount\)/);
});

test('deposit, exit and claim all reread through afterTx', () => {
  const s = src('components/MemberActions.tsx');
  assert.match(s, /afterTx\(publicClient, async \(publicClient\) => await settleFlow\(publicClient, setDeposit, .*, rereadAfterTx\);\r?\n/);
  assert.match(s, /afterTx\(publicClient, async \(publicClient\) => await settleFlow\(publicClient, setExit, .*, rereadAfterTx\);\r?\n/);
  const reread = s.slice(s.indexOf('function rereadAfterTx'), s.indexOf('async function handleDeposit'));
  for (const call of ['setShares(null)', 'setDepositStatus(null)', 'setExitGate(null)', 'txSignal.emit(block)']) {
    assert.ok(reread.includes(call), `rereadAfterTx no longer calls ${call}`);
  }
  assert.ok(
    src('components/EscrowClaims.tsx').includes('await afterTx(publicClient, async (publicClient) => await confirmTx(publicClient, r.claimHash), txSignal.emit);'),
  );
});

test('every view that shows balances reads not before the settled block, and again when it changes', () => {
  for (const [file, deps] of /** @type {const} */ ([
    ['components/MemberActions.tsx', '[connected, address, vaultAddr, publicClient, settled]'],
    ['components/EscrowClaims.tsx', '[connected, address, usdc, publicClient, vaultAddr, vault.basket, settled]'],
    ['components/ContractTab.tsx', 'vaultAddr, vault.basket, settled]'],
    ['lib/live-vaults.ts', '}, [settled]);'],
  ])) {
    const s = src(file);
    assert.match(s, /readClient\((publicClient|client), settled\.block\)/, `${file} reads at latest`);
    assert.ok(s.includes(deps), `${file} does not read again after a transaction`);
  }
  assert.match(src('components/MemberActions.tsx'), /setAddrs\(\(prev\) => samePair\(prev, a\)\);/);
  const hook = src('lib/live-vaults.ts');
  assert.match(hook, /useSyncExternalStore\(txSignal\.subscribe, txSignal\.current/);
  assert.equal(hook.match(/setState\(\(prev\) => afterRead\(prev, /g)?.length, 2);
  assert.match(hook, /fetchLiveVaults\(cfg, client\)/);
});

test('a settled transaction changes the snapshot, keeps the newest block, and unsubscribes cleanly', async () => {
  const { createTxSignal } = await import('../src/lib/post-tx.ts');
  const signal = createTxSignal();
  let calls = 0;
  const stop = signal.subscribe(() => calls++);
  const first = signal.current();
  signal.emit(10n);
  assert.notEqual(signal.current(), first);
  assert.deepEqual(signal.current(), { n: 1, block: 10n });
  signal.emit(null);
  signal.emit(7n);
  assert.deepEqual(signal.current(), { n: 3, block: 10n });
  stop();
  signal.emit(11n);
  assert.equal(calls, 3);
});

test('the reread runs whatever the outcome, with the receipt block', async () => {
  const { afterTx } = await import('../src/lib/post-tx.ts');
  const client = { waitForTransactionReceipt: async (/** @type {object} */ _a) => ({ status: 'reverted', blockNumber: 42n }) };
  /** @type {(bigint | null)[]} */
  const seen = [];
  const result = await afterTx(client, async (c) => (await c.waitForTransactionReceipt({}), false), (b) => seen.push(b));
  assert.equal(result, false);
  await afterTx(client, async () => 'unconfirmed', (b) => seen.push(b));
  assert.deepEqual(seen, [42n, null]);
});

/** A node whose head advances through `heads`, and whose first `fail` reads are refused. */
function laggingNode(/** @type {bigint[]} */ heads, fail = 0) {
  const asked = /** @type {unknown[]} */ ([]);
  let failures = fail;
  return {
    asked,
    getBlockNumber: async () => /** @type {bigint} */ (heads.length > 1 ? heads.shift() : heads[0]),
    readContract: async (/** @type {any} */ a) => {
      asked.push(a.blockNumber);
      if (failures-- > 0) throw new Error('header not found');
      return 'fresh';
    },
    multicall: async (/** @type {any} */ a) => {
      asked.push(a.blockNumber);
      return [{ status: failures-- > 0 ? 'failure' : 'success' }];
    },
  };
}
const quick = { attempts: 3, sleep: async () => {} };

test('a read after a transaction waits for the receipt block and pins to it', async () => {
  const { readClient } = await import('../src/lib/post-tx.ts');
  const node = laggingNode([9n, 12n]);
  const reads = await readClient(node, 10n, quick);
  assert.equal(await reads.getBlockNumber(), 12n);
  assert.equal(await reads.readContract({}), 'fresh');
  await reads.multicall({});
  assert.deepEqual(node.asked, [12n, 12n]);
  assert.equal(await readClient(node, null, quick), node);
});

test('a read after a transaction retries a bounded number of times', async () => {
  const { readClient } = await import('../src/lib/post-tx.ts');
  await assert.rejects(readClient(laggingNode([9n]), 10n, quick), /behind block 10/);

  const flaky = await readClient(laggingNode([10n], 2), 10n, quick);
  assert.equal(await flaky.readContract({}), 'fresh');
  const down = await readClient(laggingNode([10n], 9), 10n, quick);
  await assert.rejects(down.readContract({}), /header not found/);

  const node = laggingNode([10n], 2);
  const reads = await readClient(node, 10n, quick);
  assert.deepEqual(await reads.multicall({}), [{ status: 'success' }]);
  assert.equal(node.asked.length, 3);
});

test('a failed reread keeps the last good page, and an unread manifest does not withdraw the panels', async () => {
  const { afterRead } = await import('../src/lib/post-tx.ts');
  const page = (/** @type {string} */ manifestVerified, /** @type {number} */ nav) =>
    ({ kind: 'ready', data: [{ address: '0x1', manifestVerified, nav }] });
  const loading = { kind: 'loading' };
  const error = { kind: 'error' };
  const good = page('verified', 1);
  assert.equal(afterRead(/** @type {any} */ (loading), error), error);
  assert.equal(afterRead(/** @type {any} */ (good), error), good);
  assert.deepEqual(afterRead(good, page('unknown', 2)), page('verified', 2));
  assert.deepEqual(afterRead(good, page('not-found', 2)), page('not-found', 2));
  assert.deepEqual(afterRead(page('unknown', 1), page('unknown', 2)), page('unknown', 2));
});

test('an unchanged address pair keeps its identity', async () => {
  const { samePair } = await import('../src/lib/post-tx.ts');
  const a = { usdc: '0x1', governance: '0x2' };
  assert.equal(samePair(a, { ...a }), a);
  const b = { usdc: '0x1', governance: '0x3' };
  assert.equal(samePair(a, b), b);
});

test('an escrow asset that could not be reread keeps its last good entry, for that member only', async () => {
  const { mergeClaimable } = await import('../src/lib/post-tx.ts');
  const prev = { key: 'me', list: [{ asset: 'a' }, { asset: 'b' }] };
  assert.deepEqual(mergeClaimable(prev, 'me', [], [{ asset: 'b' }]).list, [{ asset: 'b' }]);
  assert.deepEqual(mergeClaimable(prev, 'other', [], [{ asset: 'b' }]).list, []);
  assert.ok(src('components/EscrowClaims.tsx').includes('mergeClaimable(prev, readKey, c, unread)'));
});

test('a failed escrow reread never leaves an empty list to read as nothing claimable', () => {
  assert.ok(src('components/EscrowClaims.tsx').includes('setRead((r) => (r && r.list.length > 0 ? r : null));'));
});
