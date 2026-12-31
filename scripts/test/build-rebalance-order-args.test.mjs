/**
 * Argument parsing of scripts/build-rebalance-order.mjs. The script prints a payload whose fields
 * are frozen into a proposal's `actionHash`, so an argument it did not understand has to stop the
 * run. It used to look up each flag by name and ignore everything else: `--tokenout 0x...` or
 * `--token-out=0x...` sized an order for the default output asset, a misspelled
 * `--max-slippage-bps` fell back to the derived value, an empty `--floor-buffer-bps` became 0, and
 * a repeated flag used the first value without saying so.
 *
 * Each parsing refusal is checked by running the real script. Arguments are parsed before any chain
 * call, and RPC_URL points at a closed local port, so none of these reach a network. The tests that
 * call `main()` use a stub chain reader, so they start no `cast`.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main, parseCliArgs } from '../build-rebalance-order.mjs';

const SCRIPT = fileURLToPath(new URL('../build-rebalance-order.mjs', import.meta.url));
const VAULT = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x171a4217b86a807a64eb94757db6849fb4bdbaa0';
const USDC = '0x3600000000000000000000000000000000000000';
const REQUIRED = ['--vault', VAULT, '--amount-in', '5000000'];

const REFUSED = [
  ['a misspelled --token-out', [...REQUIRED, '--tokenout', TOKEN], /unknown argument "--tokenout"/],
  ['a misspelled --max-slippage-bps', [...REQUIRED, '--max-slipage-bps', '35'], /unknown argument "--max-slipage-bps"/],
  ['a misspelled boolean flag', [...REQUIRED, '--accept-partial'], /unknown argument "--accept-partial"/],
  ['the --name=value form', [...REQUIRED, `--token-out=${TOKEN}`], /unknown argument "--token-out"\. Flags are written --name value/],
  ['a stray positional', [...REQUIRED, '35'], /unknown argument \(a value with no flag before it\)/],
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

const KEYED_URL = 'https://rpc.example.invalid/v2/NOT-A-REAL-KEY';
const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], {
  encoding: 'utf8',
  env: { ...process.env, RPC_URL: 'http://127.0.0.1:1' },
});

test('an unknown argument is reported without its value', () => {
  for (const extra of [`--rpc-url=${KEYED_URL}`, KEYED_URL, '--rpc=NOT-A-REAL-KEY', 'NOT-A-REAL-KEY']) {
    const res = run([...REQUIRED, extra]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unknown argument/);
    assert.doesNotMatch(res.stderr, /NOT-A-REAL-KEY/);
  }
});

test('a URL in another argument error is cut to scheme and host', () => {
  const res = run([...REQUIRED, '--fee', KEYED_URL]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--fee "https:\/\/rpc\.example\.invalid" is not a non-negative integer/);
  assert.doesNotMatch(res.stderr, /NOT-A-REAL-KEY/);
});

// Canned chain answers, keyed by function signature (or by the cast subcommand). They describe a
// 5 USDC order into an 8 decimal asset whose derived tolerance is above 20 bps and under 60 bps.
const ANSWERS = {
  'chain-id': '4663',
  'block-number': '1',
  block: '1800000000',
  'usdc()(address)': USDC,
  'oracle()(address)': VAULT,
  'idleUsdc()(uint256)': '1000000000',
  'MAX_REBALANCE_SLIPPAGE_BPS()(uint256)': '200',
  'governance()(address)': VAULT,
  'configOf(address)(uint32,uint32,uint32,uint32,uint16,uint16,uint16,uint32)': '3600\n3600\n3600\n86400\n0\n0\n0\n0',
  'assetUnit(address)(uint256)': '100000000',
  'isAllowedAdapter(address)(bool)': 'true',
  'router()(address)': VAULT,
  'allowedSelector(bytes4)(bool)': 'true',
  'factory()(address)': VAULT,
  'getPool(address,address,uint24)(address)': VAULT,
  'liquidity()(uint128)': '1',
  'balanceOf(address)(uint256)': '1000000000000',
  'fee()(uint24)': '500',
  'slot0()(uint160,int24,uint16,uint16,uint16,uint8,bool)': String(BigInt(Math.round(Math.sqrt(7142 / 5e6) * 2 ** 96))),
  'token0()(address)': USDC,
  'priceWad(address)(uint256)': String(70000n * 10n ** 18n),
  'usdcScalar()(uint256)': String(10n ** 12n),
};

/** Runs main() in process. It ends at the first refusal or at the first encoding step. */
async function runMain(t, extra) {
  const out = [];
  const keep = (line = '') => out.push(String(line));
  const mocks = [
    t.mock.method(console, 'log', keep),
    t.mock.method(console, 'error', keep),
    t.mock.method(process, 'exit', () => { throw new Error('refused'); }),
  ];
  const read = {
    cast: (...args) => {
      const answer = ANSWERS[args[0] === 'call' ? args[2] : args[0]];
      assert.notEqual(answer, undefined, `no stub answer for cast ${args.join(' ')}`);
      return answer;
    },
    castPure: () => { throw new Error('reached encoding'); },
  };
  let ended = 'finished';
  try {
    await main([...REQUIRED, '--token-out', TOKEN, '--floor-buffer-bps', '10', ...extra], read);
  } catch (e) {
    ended = e.message;
  } finally {
    for (const m of mocks) m.mock.restore();
  }
  return { ended, text: out.join('\n') };
}

test('main() hands --max-slippage-bps to the order', async (t) => {
  const derived = await runMain(t, []);
  assert.equal(derived.ended, 'reached encoding', derived.text);
  assert.match(derived.text, /chosen +\d+ +\(derived default\)/);

  const chosen = await runMain(t, ['--max-slippage-bps', '60']);
  assert.equal(chosen.ended, 'reached encoding', chosen.text);
  assert.match(chosen.text, /chosen +60 +\(--max-slippage-bps override\)/);

  const outside = await runMain(t, ['--max-slippage-bps', '201']);
  assert.equal(outside.ended, 'refused');
  assert.match(outside.text, /--max-slippage-bps 201 is outside 1\.\.200/);
});

test('main() allows a short deadline only with --accept-partial-window', async (t) => {
  // 20000 s is past the earliest execution (10800 s) and short of window end plus margin (100800 s).
  const refused = await runMain(t, ['--ttl', '20000']);
  assert.equal(refused.ended, 'refused');
  assert.match(refused.text, /--ttl 20000s does not cover the execution window/);

  const accepted = await runMain(t, ['--ttl', '20000', '--accept-partial-window']);
  assert.equal(accepted.ended, 'reached encoding', accepted.text);
});

test('main() allows a tolerance under the derived one only with --allow-below-derived', async (t) => {
  const refused = await runMain(t, ['--max-slippage-bps', '20']);
  assert.equal(refused.ended, 'refused');
  assert.match(refused.text, /--max-slippage-bps 20 is below the derived minimum/);

  const allowed = await runMain(t, ['--max-slippage-bps', '20', '--allow-below-derived']);
  assert.equal(allowed.ended, 'reached encoding', allowed.text);
  assert.match(allowed.text, /chosen +20 +\(--max-slippage-bps override\)/);
});
