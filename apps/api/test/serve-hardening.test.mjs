// @ts-check
/**
 * Boot-time numeric env parsing, and what a reload does when the snapshot file goes missing, is
 * replaced mid-read, is read slowly, or never finishes reading.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fsPromises, { mkdtemp, readFile, rename, rm, utimes } from 'node:fs/promises';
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
 * handle (`during` then runs inside the handle's read and `after` when it closes). Every later read
 * is untouched. An `open` of `path` without 'r' throws, so a changed caller cannot skip the hooks.
 */
function aroundNextRead(path, { before = async () => {}, during = async () => {}, after = async () => {} }) {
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
    if (p !== path) return open(p, flags, ...rest);
    assert.equal(flags, 'r', 'aroundNextRead expects the snapshot to be opened with r');
    restore();
    await before();
    let handle;
    try { handle = await open(p, flags, ...rest); } catch (err) { await after(); throw err; }
    const close = handle.close.bind(handle);
    handle.close = async () => { await close(); await after(); };
    const read = handle.readFile.bind(handle);
    handle.readFile = async (...args) => { await during(); return read(...args); };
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
    await arrive({ reached: reached.promise }, slow);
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

const LIMIT_MS = 10_000;
const bounded = { timeout: 5_000 };
const turn = () => new Promise((resolve) => setImmediate(resolve));

/** A hook that reports when it is reached and then waits to be released or failed. */
function gate() {
  const reached = Promise.withResolvers();
  const held = Promise.withResolvers();
  return {
    reached: reached.promise,
    wait: () => { reached.resolve(); return held.promise; },
    release: () => held.resolve(),
    fail: (err) => held.reject(err),
  };
}

const failures = (app) => app.metrics.get('vault_api_snapshot_reload_failures_total');
const beatOnDisk = (app) => readFile(app.heartbeat.path, 'utf8');

/** Wait until `pending` reaches `stuck`; fail at once, not at the test timeout, if it settles first. */
const arrive = (stuck, pending) =>
  Promise.race([stuck.reached, pending.then(() => assert.fail('the hooked read was never reached'))]);

/** Start a reload that stops at `stuck` and let the limit pass. */
async function giveUp(t, app, stuck) {
  const reload = app.reload();
  await arrive(stuck, reload);
  t.mock.timers.tick(LIMIT_MS);
  assert.equal(await reload, false);
}

for (const [where, phase] of [['opening', 'before'], ['reading', 'during']]) {
  test(`a read stuck while ${where} is given up, and a later tick serves the newer file`, bounded, async (t) => {
    await withSnapshot(async ({ statePath, save, build, hook }) => {
      await save(100);
      const app = await build();
      assert.equal(await app.reload(), true);
      const beat = await beatOnDisk(app);
      t.mock.timers.enable({ apis: ['setTimeout'] });

      const stuck = gate();
      hook({ [phase]: stuck.wait });
      await giveUp(t, app, stuck);
      assert.equal(failures(app), 1);
      assert.equal(await beatOnDisk(app), beat);

      // Windows will not rename over a file the stuck read still holds open, so move it aside first.
      await rename(statePath, `${statePath}.held`);
      await save(101);
      assert.equal(await app.reload(), true);
      assert.equal(app.state.lastBlock, 101);
      stuck.release();
    });
  });
}

for (const [name, phase] of [['older content', 'after'], ['content newer than what is served', 'before']]) {
  test(`a given-up read that finishes later with ${name} changes nothing`, bounded, async (t) => {
    await withSnapshot(async ({ statePath, save, build, hook }) => {
      await save(100);
      const app = await build();
      t.mock.timers.enable({ apis: ['setTimeout'] });

      await save(101);
      const stuck = gate();
      const closed = Promise.withResolvers();
      hook(phase === 'after'
        ? { after: async () => { closed.resolve(); await stuck.wait(); } }
        : { before: stuck.wait, after: async () => closed.resolve() });
      // `after` holds the result back once the handle has closed; `before` holds the open itself.
      await giveUp(t, app, stuck);

      await save(102);
      assert.equal(await app.reload(), true);
      const beat = await beatOnDisk(app);
      await save(103);
      const hourAgo = new Date(Date.now() - 3_600_000);
      await utimes(statePath, hourAgo, hourAgo);

      stuck.release();
      await closed.promise;
      await turn();
      assert.equal(app.state.lastBlock, 102);
      assert.ok(app.metrics.get('vault_indexer_snapshot_age_seconds') < 3599);
      assert.equal(await beatOnDisk(app), beat);
      assert.equal(failures(app), 1);
    });
  });
}

test('a given-up read that fails later closes its handle and raises nothing', bounded, async (t) => {
  await withSnapshot(async ({ save, build, hook }) => {
    await save(100);
    const app = await build();
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const stuck = gate();
    const closed = Promise.withResolvers();
    hook({ during: stuck.wait, after: async () => closed.resolve() });
    await giveUp(t, app, stuck);

    stuck.fail(new Error('late failure'));
    await closed.promise;
    await turn();
    assert.equal(failures(app), 1);
    assert.equal(app.state.lastBlock, 100);
  });
});

test('a slow read that finishes inside the limit is served', bounded, async (t) => {
  await withSnapshot(async ({ save, build, hook }) => {
    await save(100);
    const app = await build();
    t.mock.timers.enable({ apis: ['setTimeout'] });

    await save(101);
    const slow = gate();
    hook({ during: slow.wait });
    const reload = app.reload();
    await arrive(slow, reload);
    t.mock.timers.tick(LIMIT_MS - 1);
    slow.release();
    assert.equal(await reload, true);
    assert.equal(app.state.lastBlock, 101);
    assert.equal(failures(app), 0);
  });
});

test('at most two given-up reads stay outstanding, and reading resumes when one settles', bounded, async (t) => {
  await withSnapshot(async ({ save, build, hook }) => {
    await save(100);
    const app = await build();
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const first = gate();
    const closed = Promise.withResolvers();
    hook({ before: first.wait, after: async () => closed.resolve() });
    await giveUp(t, app, first);
    const second = gate();
    hook({ before: second.wait });
    await giveUp(t, app, second);

    let opened = 0;
    hook({ before: async () => { opened += 1; } });
    await save(101);
    assert.equal(await app.reload(), false);
    assert.equal(opened, 0, 'a third read must not start');
    assert.equal(failures(app), 3);

    first.release();
    await closed.promise;
    await turn();
    assert.equal(await app.reload(), true);
    assert.equal(opened, 1);
    assert.equal(app.state.lastBlock, 101);
  });
});

test('a stuck heartbeat write is given up and counted, and the next tick beats again', bounded, async (t) => {
  await withSnapshot(async ({ save, build }) => {
    await save(100);
    const app = await build();
    assert.equal(await app.reload(), true);
    const beat = await beatOnDisk(app);
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const stuck = gate();
    const { writeFile } = fsPromises;
    const restore = () => { fsPromises.writeFile = writeFile; syncBuiltinESMExports(); };
    fsPromises.writeFile = async (p, ...rest) => {
      if (p !== `${app.heartbeat.path}.tmp`) return writeFile(p, ...rest);
      restore();
      await stuck.wait();
      throw new Error('late write failure');
    };
    syncBuiltinESMExports();
    try {
      await giveUp(t, app, stuck);
      assert.equal(failures(app), 1);
      assert.equal(await beatOnDisk(app), beat);

      await save(101);
      assert.equal(await app.reload(), true);
      assert.notEqual(await beatOnDisk(app), beat);
      stuck.release();
      await turn();
    } finally {
      restore();
    }
  });
});

test('a heartbeat rename that never settles costs one reload, and later ticks keep serving newer files', bounded, async (t) => {
  await withSnapshot(async ({ save, build }) => {
    await save(100);
    const app = await build();
    assert.equal(await app.reload(), true);
    const beat = await beatOnDisk(app);
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const stuck = gate();
    const { rename } = fsPromises;
    const restore = () => { fsPromises.rename = rename; syncBuiltinESMExports(); };
    fsPromises.rename = async (from, to) => {
      if (to !== app.heartbeat.path) return rename(from, to);
      restore();
      // Never released.
      return stuck.wait();
    };
    syncBuiltinESMExports();
    try {
      await giveUp(t, app, stuck);
      for (const block of [101, 102, 103, 104, 105]) {
        await save(block);
        assert.equal(await app.reload(), true, `reload to block ${block}`);
        assert.equal(app.state.lastBlock, block);
      }
      assert.equal(failures(app), 1);
      assert.equal(await beatOnDisk(app), beat, 'the heartbeat stays stale meanwhile');
    } finally {
      restore();
    }
  });
});

test('the limit timer does not keep the process alive', bounded, async (t) => {
  await withSnapshot(async ({ save, build }) => {
    await save(100);
    const real = globalThis.setTimeout;
    const limits = [];
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
      const timer = real(fn, ms, ...rest);
      if (ms === LIMIT_MS) limits.push(timer);
      return timer;
    });
    const app = await build();
    assert.equal(await app.reload(), true);
    assert.equal(limits.length, 2, 'one for the boot read, one for the reload');
    // Checked after they are cleared; `hasRef` still reports whether `unref` was called.
    assert.deepEqual(limits.map((timer) => timer.hasRef()), [false, false]);
  });
});

test('a boot read that never finishes fails the start instead of serving an empty state', bounded, async (t) => {
  await withSnapshot(async ({ save, build, hook }) => {
    await save(100);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stuck = gate();
    hook({ before: stuck.wait });
    const built = build();
    await arrive(stuck, built);
    t.mock.timers.tick(LIMIT_MS);
    await assert.rejects(built, /not finished after 10000 ms/);
  });
});

/** A monotonic clock the test moves by hand. With the timers mocked and never ticked, only it can tell. */
function controlledClock(t) {
  const clock = { now: 1_000 };
  t.mock.method(performance, 'now', () => clock.now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return clock;
}

for (const [name, took] of [['past', LIMIT_MS + 200], ['exactly at', LIMIT_MS]]) {
  test(`a boot read that arrives ${name} the limit before the timer has run fails the start`, bounded, async (t) => {
    await withSnapshot(async ({ save, build, hook }) => {
      await save(100);
      const clock = controlledClock(t);
      const slow = gate();
      hook({ during: slow.wait });
      const built = build();
      await arrive(slow, built);
      clock.now += took;
      slow.release();
      await assert.rejects(built, /not finished after 10000 ms/);
    });
  });
}

// `parsing` moves the clock inside JSON.parse, after the file has been read and closed.
for (const [name, took, served] of [['past', LIMIT_MS + 200, false], ['exactly at', LIMIT_MS, false], ['just inside', LIMIT_MS - 1, true]]) {
  for (const spentOn of ['reading', 'parsing']) {
    test(`a reload whose result arrives ${name} the limit after ${spentOn}, before the timer has run`, bounded, async (t) => {
      await withSnapshot(async ({ statePath, save, build, hook }) => {
        await save(100);
        const app = await build();
        assert.equal(await app.reload(), true);
        const beat = await beatOnDisk(app);
        await save(101);
        const hourAgo = new Date(Date.now() - 3_600_000);
        await utimes(statePath, hourAgo, hourAgo);
        const clock = controlledClock(t);
        const slow = gate();
        hook({ during: slow.wait });
        const reload = app.reload();
        await arrive(slow, reload);
        if (spentOn === 'reading') clock.now += took;
        else {
          const parse = JSON.parse;
          t.mock.method(JSON, 'parse', (...args) => { clock.now += took; return parse(...args); }, { times: 1 });
        }
        slow.release();

        assert.equal(await reload, served);
        assert.equal(app.state.lastBlock, served ? 101 : 100);
        assert.equal(app.metrics.get('vault_indexer_snapshot_age_seconds') >= 3599, served);
        assert.equal((await beatOnDisk(app)) !== beat, served);
        assert.equal(failures(app), served ? 0 : 1);
      });
    });
  }
}

test('a heartbeat write that finishes late, before the timer has run, leaves the state applied and counts a failure', bounded, async (t) => {
  await withSnapshot(async ({ save, build }) => {
    await save(100);
    const app = await build();
    await save(101);
    const clock = controlledClock(t);

    const slow = gate();
    const { writeFile } = fsPromises;
    const restore = () => { fsPromises.writeFile = writeFile; syncBuiltinESMExports(); };
    fsPromises.writeFile = async (p, ...rest) => {
      if (p !== `${app.heartbeat.path}.tmp`) return writeFile(p, ...rest);
      restore();
      await slow.wait();
      return writeFile(p, ...rest);
    };
    syncBuiltinESMExports();
    try {
      const reload = app.reload();
      await arrive(slow, reload);
      clock.now += LIMIT_MS;
      slow.release();
      assert.equal(await reload, false);
      assert.equal(app.state.lastBlock, 101);
      assert.equal(failures(app), 1);
    } finally {
      restore();
    }
  });
});
