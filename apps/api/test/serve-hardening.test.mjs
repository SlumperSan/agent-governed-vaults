// @ts-check
/**
 * Boot-time numeric env parsing, and what a reload does when the snapshot file goes missing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolveApiConfig, buildApiServer } from '../src/serve.mjs';
import { emptyState } from '../../../packages/indexer/src/projections.mjs';
import { saveSnapshot } from '../../../packages/indexer/src/store.mjs';

const BASE_ENV = { PRICE_ASSET: '0x' + 'c'.repeat(40), PRICE_PAYTO: '0x' + '9'.repeat(40) };
const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SVM_ENV = {
  PRICE_ASSET: MINT, PRICE_PAYTO: MINT, FACILITATOR: 'svm', SVM_RPC_URL: 'http://localhost:8899',
  SVM_KEYPAIR: 'unused', SVM_DESTINATION_TOKEN_ACCOUNT: MINT, SVM_DECIMALS: '6',
};

/** [env name, values that must refuse to boot, smallest value that must be accepted] */
const INTEGERS = [
  ['PORT', ['abc', '-1', '65536', '80.5'], '0'],
  ['RELOAD_MS', ['5s', '0', '-5', '2147483648'], '1'],
  ['MAX_URL_BYTES', ['2kb', '0'], '1'],
  ['MAX_BODY_BYTES', ['8k', '-1'], '0'],
  ['MAX_HEADER_BYTES', ['16kb', '0'], '1'],
  // -1 is the worst of these: the limiter's eviction loop `while (size > -1)` never ends.
  ['RATE_LIMIT_MAX_IPS', ['10k', '-1', '0'], '1'],
];

for (const [name, bad, smallest] of INTEGERS) {
  test(`${name} refuses a value that is not an integer in range`, () => {
    for (const value of bad)
      assert.throws(() => resolveApiConfig({ ...BASE_ENV, [name]: value }), new RegExp(`${name} must be an integer`), value);
    assert.doesNotThrow(() => resolveApiConfig({ ...BASE_ENV, [name]: smallest }));
  });
}

test('a blank numeric value means the default, not zero', () => {
  const cfg = resolveApiConfig({ ...BASE_ENV, PORT: '  ', MAX_BODY_BYTES: ' ' });
  assert.equal(cfg.port, 8402);
  assert.equal(cfg.limits.maxBodyBytes, 8192);
});

test('FACILITATOR_MAX_TIMEOUT_SECONDS and SVM_DECIMALS are checked in the mode that reads them', () => {
  const standard = { ...BASE_ENV, FACILITATOR: 'standard', FACILITATOR_URL: 'http://localhost:1', FACILITATOR_NETWORK: 'eip155:8453' };
  assert.throws(() => resolveApiConfig({ ...standard, FACILITATOR_MAX_TIMEOUT_SECONDS: '1m' }), /FACILITATOR_MAX_TIMEOUT_SECONDS must be an integer/);
  assert.throws(() => resolveApiConfig({ ...SVM_ENV, SVM_DECIMALS: 'six' }), /SVM_DECIMALS must be an integer/);
  assert.equal(resolveApiConfig(SVM_ENV).price.svm?.decimals, 6);
});

test('PRICE_AMOUNT must be a whole number of base units', () => {
  for (const value of ['0.01', '-1', '1e4', '$10000'])
    assert.throws(() => resolveApiConfig({ ...BASE_ENV, PRICE_AMOUNT: value }), /PRICE_AMOUNT must be a whole number/, value);
  assert.equal(resolveApiConfig({ ...BASE_ENV, PRICE_AMOUNT: ' 25000 ' }).price.amount, '25000');
});

test('a reload keeps the last good state when a previously loaded snapshot goes missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'api-lost-snapshot-'));
  try {
    const statePath = join(dir, 'state.json');
    const state = emptyState();
    state.lastBlock = 100;
    await saveSnapshot(statePath, state);
    const app = await buildApiServer(resolveApiConfig({ ...BASE_ENV, STATE_PATH: statePath }), { log: {} });

    await rm(statePath);
    assert.equal(await app.reload(), false);
    assert.equal(app.state.lastBlock, 100);
    assert.equal(app.metrics.get('vault_api_snapshot_reload_failures_total'), 1);
    assert.notEqual(app.metrics.get('vault_indexer_snapshot_age_seconds'), -1);

    // The file coming back is picked up with no restart.
    state.lastBlock = 101;
    await saveSnapshot(statePath, state);
    assert.equal(await app.reload(), true);
    assert.equal(app.state.lastBlock, 101);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reload with no snapshot yet is not a failure (the indexer has not written one)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'api-no-snapshot-'));
  try {
    const app = await buildApiServer(resolveApiConfig({ ...BASE_ENV, STATE_PATH: join(dir, 'state.json') }), { log: {} });
    assert.equal(await app.reload(), true);
    assert.equal(app.state.lastBlock, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
