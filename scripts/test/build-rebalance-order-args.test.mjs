/**
 * Argument parsing of scripts/build-rebalance-order.mjs. The script prints a payload whose fields
 * are frozen into a proposal's `actionHash`, so an argument it did not understand has to stop the
 * run. It used to look up each flag by name and ignore everything else: `--tokenout 0x...` or
 * `--token-out=0x...` sized an order for the default output asset, a misspelled
 * `--max-slippage-bps` fell back to the derived value, an empty `--floor-buffer-bps` became 0, and
 * a repeated flag used the first value without saying so.
 *
 * Each refusal is checked by running the real script. Arguments are parsed before any chain call,
 * and RPC_URL points at a closed local port, so none of these reach a network.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCliArgs } from '../build-rebalance-order.mjs';

const SCRIPT = fileURLToPath(new URL('../build-rebalance-order.mjs', import.meta.url));
const VAULT = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x171a4217b86a807a64eb94757db6849fb4bdbaa0';
const REQUIRED = ['--vault', VAULT, '--amount-in', '5000000'];

const REFUSED = [
  ['a misspelled --token-out', [...REQUIRED, '--tokenout', TOKEN], /unknown argument "--tokenout"/],
  ['a misspelled --max-slippage-bps', [...REQUIRED, '--max-slipage-bps', '35'], /unknown argument "--max-slipage-bps"/],
  ['a misspelled boolean flag', [...REQUIRED, '--accept-partial'], /unknown argument "--accept-partial"/],
  ['the --name=value form', [...REQUIRED, `--token-out=${TOKEN}`], /unknown argument "--token-out=.*--name value/],
  ['a stray positional', [...REQUIRED, '35'], /unknown argument "35"/],
  ['a repeated flag', [...REQUIRED, '--amount-in', '9000000'], /--amount-in was given more than once/],
  ['a flag with no value at the end', [...REQUIRED, '--token-out'], /--token-out needs a value/],
  ['a flag whose value is the next flag', ['--vault', '--amount-in', '5000000'], /--vault needs a value/],
  ['an empty value', [...REQUIRED, '--floor-buffer-bps', ''], /--floor-buffer-bps needs a value/],
  ['a blank value', [...REQUIRED, '--ttl', ' '], /--ttl needs a value/],
  ['a negative integer', [...REQUIRED, '--floor-buffer-bps', '-50'], /--floor-buffer-bps "-50" is not a non-negative integer/],
  ['a decimal amount', ['--vault', VAULT, '--amount-in', '5.0'], /--amount-in "5\.0" is not a non-negative integer/],
];

for (const [name, args, message] of REFUSED) {
  test(`the script refuses ${name} before any chain call`, () => {
    const res = spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { ...process.env, RPC_URL: 'http://127.0.0.1:1' },
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, message);
    assert.equal(res.stdout, '', 'nothing may be printed for a command line that was not understood');
  });
}

test('every documented flag is accepted and keeps the value it was given', () => {
  const opts = parseCliArgs([
    ...REQUIRED, '--fee', '500', '--ttl', '90000', '--token-out', TOKEN, '--adapter', VAULT,
    '--accept-partial-window', '--max-slippage-bps', '60', '--allow-below-derived', '--floor-buffer-bps', '0',
  ]);
  assert.deepEqual(Object.fromEntries(opts), {
    vault: VAULT,
    'amount-in': '5000000',
    fee: '500',
    ttl: '90000',
    'token-out': TOKEN,
    adapter: VAULT,
    'accept-partial-window': true,
    'max-slippage-bps': '60',
    'allow-below-derived': true,
    'floor-buffer-bps': '0',
  });
});

test('an omitted flag stays absent, so the caller applies its own default', () => {
  assert.deepEqual([...parseCliArgs(REQUIRED).keys()], ['vault', 'amount-in']);
});
