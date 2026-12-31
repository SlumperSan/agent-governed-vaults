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

test('escrowed balance: both places that show one format it', () => {
  for (const file of ['components/EscrowClaims.tsx', 'components/ContractTab.tsx']) {
    const s = src(file);
    assert.match(s, /escrowDecimals\(/, `${file} does not look up the asset decimals`);
    assert.doesNotMatch(s, /\{c\.amount\.toString\(\)\}/, `${file} renders base units`);
  }
});

test('after a settled deposit or exit, member reads are cleared and read again', () => {
  const s = src('components/MemberActions.tsx');
  for (const [from, to] of [['async function handleDeposit', 'async function handleExit'], ['async function handleExit', 'async function handleCommit']]) {
    const body = s.slice(s.indexOf(from), s.indexOf(to));
    const settle = body.indexOf('await settleFlow(');
    assert.ok(settle >= 0 && body.indexOf('rereadAfterTx();') > settle, `${from} does not reread after settling`);
  }
  const reread = s.slice(s.indexOf('function rereadAfterTx'), s.indexOf('async function handleDeposit'));
  for (const call of ['setShares(null)', 'setDepositStatus(null)', 'setExitGate(null)', 'setTxCount(', 'reloadVaults()']) {
    assert.ok(reread.includes(call), `rereadAfterTx no longer calls ${call}`);
  }
  assert.match(s, /\}, \[connected, address, vaultAddr, publicClient, txCount\]\);/);
  // An unchanged address pair must keep its identity, or the reread re-runs the vote-custody
  // effect and asks the wallet for a signature after a deposit.
  assert.match(s, /setAddrs\(\(prev\) =>/);
});

test('after a settled deposit or exit, the vault totals are read again without blanking the page', () => {
  const hook = src('lib/live-vaults.ts');
  assert.match(hook, /for \(const reload of reloaders\) reload\(\);/);
  assert.match(hook, /reloaders\.add\(reload\);/);
  assert.match(hook, /\}, \[reloadKey\]\);/);
  assert.match(hook, /if \(reloadKey === 0\) setState\(loading\(\)\);/);
});
