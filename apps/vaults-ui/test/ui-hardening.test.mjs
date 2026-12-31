// @ts-check
/**
 * Two ways this surface could mislead a depositor: a comma dropped from a typed amount, and an
 * escrowed balance printed in base units. There is no JSX/TSX loader in `node --test`, so the
 * two submit handlers are cut out of `MemberActions.tsx` and run, and the rest of what concerns
 * the components is SOURCE GUARDS.
 */
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { formatUnits, parseUnits } from '../../web/src/format.mjs';

const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

const MEMBER_ACTIONS = src('components/MemberActions.tsx').replace(/\r\n/g, '\n');

/** Runs the component's own submit handler, with stand-ins for the wallet and the state setters. */
async function submit(/** @type {'Deposit' | 'Exit'} */ flow, /** @type {string} */ typed) {
  const start = MEMBER_ACTIONS.indexOf(`  async function handle${flow}() {`);
  const end = MEMBER_ACTIONS.indexOf('\n  }\n', start);
  assert.ok(start >= 0 && end > start, `handle${flow} not found in MemberActions.tsx`);
  const { outputText } = ts.transpileModule(MEMBER_ACTIONS.slice(start, end + 4), { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  /** @type {{ error: string | null, sent: unknown }} */
  const out = { error: null, sent: null };
  const send = async (/** @type {unknown[]} */ ...args) => { out.sent = args[4]; return {}; };
  const set = (/** @type {{ error: string | null }} */ s) => { out.error = s.error; };
  const scope = {
    parseUnits, closedNotice: null, connected: true, walletClient: {}, publicClient: {}, address: '0x1', vaultAddr: '0x2',
    depositInput: typed, exitInput: typed, setDeposit: set, setExit: set, setDepositInput: () => {}, setExitInput: () => {},
    sendDeposit: send, sendRequestExit: send, settleFlow: async () => false,
  };
  await new Function(...Object.keys(scope), `${outputText}\nreturn handle${flow}();`)(...Object.values(scope));
  return out;
}

for (const [flow, unit] of /** @type {const} */ ([['Deposit', 10n ** 6n], ['Exit', 10n ** 18n]])) {
  test(`amount input: ${flow.toLowerCase()} refuses a comma or underscore and sends nothing`, async () => {
    for (const typed of ['1,5', '1,500', '1,500.00', '1.500,00', '1_5', '1__2', '1._5']) {
      assert.deepEqual(await submit(flow, typed), { error: 'Digits and one decimal point only.', sent: null }, `'${typed}'`);
    }
    assert.deepEqual(await submit(flow, '1500.00'), { error: null, sent: 1500n * unit });
  });
}

test('amount input: the components get the shared parseUnits', () => {
  assert.match(src('lib/atlas.ts'), /export \{[^}]*\bparseUnits\b[^}]*\} from '@atlas\/format';/);
  assert.match(src('../vite.config.ts'), /'@atlas\/format':\s*atlas\('format'\)/);
});

test('amount input: what the app fills in or suggests holds no comma', () => {
  assert.match(MEMBER_ACTIONS, /setExitInput\(formatUnits\(shares, 18, \{ minFrac: 0, maxFrac: 18, group: false \}\)\)/);
  const balance = formatUnits(1_234_567n * 10n ** 18n, 18, { minFrac: 0, maxFrac: 18, group: false });
  assert.deepEqual(parseUnits(balance, 18), { ok: true, value: 1_234_567n * 10n ** 18n });
  for (const example of ['USDC amount', 'Shares']) assert.ok(MEMBER_ACTIONS.includes(`placeholder="${example}"`), example);
  assert.equal(MEMBER_ACTIONS.match(/set(Deposit|Exit)Input\(/g)?.length, 5, 'a new writer of an amount box: check it for commas');
});

test('escrowed balance: scaled by the asset decimals, not printed in base units', async () => {
  const { escrowDecimals } = await import('../src/lib/tx-status.ts');
  const usdc = '0xAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaaAAAAaaaa';
  const btc = '0xbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBBbbbbBBBB';
  const basket = [{ address: btc, assetUnit: 100_000_000n }];
  assert.equal(escrowDecimals(usdc.toLowerCase(), usdc, basket), 6);
  assert.equal(escrowDecimals(btc.toLowerCase(), usdc, basket), 8);
  assert.equal(escrowDecimals('0x' + 'c'.repeat(40), usdc, basket), null);
  assert.equal(formatUnits(1_500_000n, 6), '1.50');
});

test('escrowed balance: the printed figure is scaled, and raw only for an unknown asset', async () => {
  const { escrowAmount } = await import('../src/lib/tx-status.ts');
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
