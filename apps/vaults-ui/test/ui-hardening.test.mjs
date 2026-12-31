// @ts-check
/**
 * Two ways this surface could mislead a depositor: a decimal comma parsed as a thousands
 * separator, and an escrowed balance printed in base units. The components are SOURCE GUARDS:
 * no JSX/TSX loader in `node --test`.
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
