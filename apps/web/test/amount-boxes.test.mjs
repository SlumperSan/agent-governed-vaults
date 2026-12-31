// @ts-check
/**
 * The deposit box and the exit box of index.html. There is no DOM and no build step here, so each
 * render function is cut out of the page and run as written, with the real parser and previews and
 * a stand-in `openDialog` that keeps the markup.
 */
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as format from '../src/format.mjs';
import { previewDeposit } from '../src/deposit-preview.mjs';
import { previewExit, exitFeeBps, secondsUntilFeeBps } from '../src/exit-preview.mjs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

/** @param {string} name */
function pageFunction(name) {
  const start = html.indexOf(`function ${name}(x) {`);
  const end = html.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start, `${name}(x) not found in index.html`);
  return html.slice(start, end + 2);
}

/** @param {string} name @param {Record<string, unknown>} scope @param {unknown} x */
function render(name, scope, x) {
  let shown = { body: '', acts: '' };
  const all = {
    ...format, previewDeposit, previewExit, exitFeeBps, secondsUntilFeeBps,
    esc: (/** @type {unknown} */ s) => String(s ?? ''),
    noticeHtml: () => '', signNotice: () => '', tokenAmount: () => '',
    openDialog: (/** @type {{body:string, acts:string}} */ d) => { shown = d; },
    ...scope,
  };
  new Function(...Object.keys(all), `${pageFunction(name)}\nreturn ${name};`)(...Object.values(all))(x);
  return shown;
}

const WAD = 10n ** 18n;
const vault = {
  name: 'V', navWad: 10_000n * WAD, totalShares: 10_000n * WAD, idleUsdc: 10_000_000_000n, basket: [],
  minDepositUsdc: 1_000_000n, capacityCapUsdc: 0n, totalPendingUsdc: 0n,
  exitFeeMaxBps: 0, exitFeeDecayPeriodSec: 0,
};

const deposit = (/** @type {string} */ amount) => render('renderDeposit', {
  state: { wallet: { usdcBalance: 1_000_000_000_000n } },
  draft: { amount, skip: false, ackFreeze: false, ackWindow: false, typed: '', step: 1 },
}, { vault, position: null, frozen: false, facts: { hasPendingDeposit: false } });

const exit = (/** @type {string} */ shares) => render('renderExit', {
  exitDraft: { shares, all: false, typed: '', step: 1 },
}, {
  vault,
  position: { shares: 5_000n * WAD, costBasisUsdc: 5_000_000_000n, tenureSec: 0, feeBpsNow: 0n },
  mode: { mode: 'I', label: 'Mode I' },
});

const MESSAGE = 'Digits and one decimal point only.';
const BOXES = /** @type {const} */ ([
  ['deposit', deposit, 'amtErr', 'dep-next'],
  ['exit', exit, 'shrErr', 'exit-next'],
]);

for (const [box, show, errId, act] of BOXES) {
  test(`${box} box: a comma or underscore shows the message and Continue stays blocked`, () => {
    for (const typed of ['1,5', '1,500', '1,500.00', '1.500,00', '1_5', '1__2', '1._5']) {
      const { body, acts } = show(typed);
      assert.ok(body.includes(`<span class="err" id="${errId}">${MESSAGE}</span>`), `'${typed}' shows no message`);
      assert.match(acts, new RegExp(`data-act="${act}" disabled>Continue<`), `'${typed}' leaves Continue armed`);
    }
  });

  test(`${box} box: digits and one decimal point are accepted`, () => {
    for (const typed of ['1.5', '1500', '1500.00']) {
      const { body, acts } = show(typed);
      assert.ok(!body.includes(`id="${errId}"`), `'${typed}' shows an error`);
      assert.match(acts, new RegExp(`data-act="${act}">Continue<`), `'${typed}' is blocked`);
    }
  });
}

test('neither box shows an example amount with a comma', () => {
  const examples = [...html.matchAll(/<input id="(?:amt|shr)"[^>]*?placeholder="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(examples, ['1000.00']);
});
