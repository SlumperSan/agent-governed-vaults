// @ts-check
/**
 * Boot-time numeric env parsing, and what a reload does when the snapshot file goes missing, is
 * replaced mid-read, or is read slowly.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fsPromises, { mkdtemp, rename, rm, utimes } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { resolveApiConfig, buildApiServer } from '../src/serve.mjs';
import { emptyState } from '../../../packages/indexer/src/projections.mjs';
import { saveSnapshot } from '../../../packages/indexer/src/store.mjs';
import { readHeartbeatFile } from '../../../packages/oplog/src/heartbeat.mjs';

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

test('a blank value for a required SVM setting is refused, not booted as undefined', () => {
  for (const name of ['SVM_RPC_URL', 'SVM_KEYPAIR', 'SVM_DESTINATION_TOKEN_ACCOUNT', 'SVM_DECIMALS'])
    assert.throws(() => resolveApiConfig({ ...SVM_ENV, [name]: '  ' }), new RegExp(`requires ${name}`), name);
});

test('a blank RATE_LIMIT_PER_SEC, RATE_LIMIT_BURST or CHAIN_ID counts as unset', () => {
  const cfg = resolveApiConfig({ ...BASE_ENV, RATE_LIMIT_PER_SEC: ' ', RATE_LIMIT_BURST: ' ', CHAIN_ID: ' ' });
  assert.equal(cfg.rateLimit.enabled, true);
  assert.equal(cfg.rateLimit.refillPerSec, 5);
  assert.equal(cfg.rateLimit.capacity, 60);
  assert.equal(cfg.chainId, null);
});

test('FACILITATOR_MAX_TIMEOUT_SECONDS has a minimum of 1', () => {
  const standard = { ...BASE_ENV, FACILITATOR: 'standard', FACILITATOR_URL: 'http://localhost:1', FACILITATOR_NETWORK: 'eip155:8453' };
  assert.throws(() => resolveApiConfig({ ...standard, FACILITATOR_MAX_TIMEOUT_SECONDS: '0' }), /FACILITATOR_MAX_TIMEOUT_SECONDS must be an integer/);
  assert.equal(resolveApiConfig({ ...standard, FACILITATOR_MAX_TIMEOUT_SECONDS: '1' }).standard?.maxTimeoutSeconds, 1);
});

test('SVM_DECIMALS runs from 0 to 255', () => {
  for (const value of ['-1', '256'])
    assert.throws(() => resolveApiConfig({ ...SVM_ENV, SVM_DECIMALS: value }), /SVM_DECIMALS must be an integer/, value);
  for (const value of ['0', '255'])
    assert.equal(resolveApiConfig({ ...SVM_ENV, SVM_DECIMALS: value }).price.svm?.decimals, Number(value));
});

test('a value past the largest safe integer is refused', () => {
  assert.throws(() => resolveApiConfig({ ...BASE_ENV, MAX_BODY_BYTES: '9007199254740992' }), /MAX_BODY_BYTES must be an integer/);
  assert.equal(resolveApiConfig({ ...BASE_ENV, MAX_BODY_BYTES: '9007199254740991' }).limits.maxBodyBytes, Number.MAX_SAFE_INTEGER);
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

/**
 * Run `before` and `after` around the next read of `path`, through `readFile` or through an opened
 * handle (`after` then runs when the handle closes). Every later read is untouched.
 */
function aroundNextRead(path, { before = async () => {}, after = async () => {} }) {
  const { open, readFile } = fsPromises;
  const restore = () => {
    Object.assign(fsPromises, { open, readFile });
    syncBuiltinESMExports();
  };
  fsPromises.readFile = async (p, ...rest) => {
    if (p !== path) return readFile(p, ...rest);
    restore();
    await before();
    try { return await readFile(p, ...rest); } finally { await after(); }
  };
  fsPromises.open = async (p, flags, ...rest) => {
    if (p !== path || flags !== 'r') return open(p, flags, ...rest);
    restore();
    await before();
    let handle;
    try { handle = await open(p, flags, ...rest); } catch (err) { await after(); throw err; }
    const close = handle.close.bind(handle);
    handle.close = async () => { await close(); await after(); };
    return handle;
  };
  syncBuiltinESMExports();
  return restore;
}

async function withSnapshot(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'api-snapshot-read-'));
  const statePath = join(dir, 'state.json');
  const save = async (lastBlock) => {
    const state = emptyState();
    state.lastBlock = lastBlock;
    await saveSnapshot(statePath, state);
  };
  const build = () => buildApiServer(resolveApiConfig({ ...BASE_ENV, STATE_PATH: statePath, HEARTBEAT_DIR: dir }), { log: {} });
  let restore = () => {};
  const hook = (hooks) => { restore = aroundNextRead(statePath, hooks); };
  try {
    await fn({ statePath, save, build, hook });
  } finally {
    restore();
    await rm(dir, { recursive: true, force: true });
  }
}

test('a snapshot missing only for the instant of the read neither empties the API nor beats its heartbeat', async () => {
  await withSnapshot(async ({ statePath, save, build, hook }) => {
    await save(100);
    const app = await build();
    assert.equal(await app.reload(), true);
    const beat = await readHeartbeatFile(app.heartbeat.path);
    await delay(20);

    hook({ before: () => rename(statePath, `${statePath}.away`), after: () => rename(`${statePath}.away`, statePath) });
    assert.equal(await app.reload(), false);
    assert.equal(app.state.lastBlock, 100);
    assert.equal(app.metrics.get('vault_api_snapshot_reload_failures_total'), 1);
    assert.equal((await readHeartbeatFile(app.heartbeat.path)).ts, beat.ts);

    assert.equal(await app.reload(), true, 'the next read finds the file again');
  });
});

test('a snapshot removed right after the boot read is still remembered as seen', async () => {
  await withSnapshot(async ({ statePath, save, build, hook }) => {
    await save(100);
    hook({ after: () => rm(statePath) });
    const app = await build();
    assert.equal(await app.reload(), false);
    assert.equal(app.state.lastBlock, 100);
  });
});

test('the reported snapshot age belongs to the version being served, not to a newer file', async () => {
  await withSnapshot(async ({ statePath, save, build, hook }) => {
    await save(100);
    const app = await build();
    await save(101);
    const hourAgo = new Date(Date.now() - 3_600_000);
    await utimes(statePath, hourAgo, hourAgo);

    hook({ after: () => save(102) });
    assert.equal(await app.reload(), true);
    assert.equal(app.state.lastBlock, 101);
    assert.ok(app.metrics.get('vault_indexer_snapshot_age_seconds') >= 3599, 'age of block 101, not of block 102');
  });
});

test('a slow reload cannot put an older snapshot back over a newer one', async () => {
  await withSnapshot(async ({ save, build, hook }) => {
    await save(100);
    const app = await build();
    await save(101);
    const held = Promise.withResolvers();
    const reached = Promise.withResolvers();
    hook({ after: () => { reached.resolve(); return held.promise; } });

    const slow = app.reload();
    await reached.promise;
    await save(102);
    let servedByNext = 0;
    const next = app.reload().then(() => { servedByNext = app.state.lastBlock; });
    await Promise.race([next, delay(250)]);
    held.resolve();
    await Promise.all([slow, next]);

    assert.ok(app.state.lastBlock >= servedByNext, `served ${servedByNext}, then went back to ${app.state.lastBlock}`);
    assert.equal(await app.reload(), true);
    assert.equal(app.state.lastBlock, 102);
  });
});
