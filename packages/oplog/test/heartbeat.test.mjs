// @ts-check
/**
 * Heartbeats: written atomically, throttled, self-describing (the writer stamps its own staleness
 * budget), and never fatal to the service that emits them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import fsPromises, { rm, mkdtemp, readdir, mkdir, open } from 'node:fs/promises';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { createHeartbeat, heartbeatPath, readHeartbeatFile, writeHeartbeatFile, defaultHeartbeatDir } from '../src/heartbeat.mjs';

const tmp = () => mkdtemp(join(tmpdir(), 'hb-'));

test('heartbeatPath / defaultHeartbeatDir', () => {
  assert.equal(heartbeatPath('/data', 'indexer'), join('/data', 'indexer.heartbeat.json'));
  assert.equal(defaultHeartbeatDir({ HEARTBEAT_DIR: '/hb' }), '/hb');
  assert.equal(defaultHeartbeatDir({ STATE_PATH: '/data/indexer-state.json' }), dirname('/data/indexer-state.json'));
  assert.equal(defaultHeartbeatDir({}), dirname('./data/indexer-state.json'));
});

test('beat() writes a readable record round-trip, creating the directory', async () => {
  const dir = join(await tmp(), 'nested');
  try {
    const hb = createHeartbeat({ dir, service: 'indexer', staleAfterMs: 36_000, now: () => 1_700_000_000_000, pid: 4242 });
    assert.equal(await hb.beat({ lastBlock: 99 }), true);
    const rec = await readHeartbeatFile(hb.path);
    assert.equal(rec.service, 'indexer');
    assert.equal(rec.ts, 1_700_000_000_000);
    assert.equal(rec.pid, 4242);
    assert.equal(rec.staleAfterMs, 36_000);
    assert.deepEqual(rec.detail, { lastBlock: 99 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the write is atomic: no .tmp is left behind for a reader to trip over', async () => {
  const dir = await tmp();
  try {
    await writeHeartbeatFile(heartbeatPath(dir, 'api'), { service: 'api', ts: 1 });
    assert.deepEqual(await readdir(dir), ['api.heartbeat.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('minIntervalMs throttles a fast loop, and force bypasses it', async () => {
  const writes = [];
  let t = 0;
  const hb = createHeartbeat({
    dir: '/x', service: 'indexer', staleAfterMs: 1000, minIntervalMs: 5000,
    now: () => t, write: async (p, r) => { writes.push(r.ts); },
  });
  assert.equal(await hb.beat(), true);      // first always writes
  t = 1000;
  assert.equal(await hb.beat(), false);     // too soon
  assert.equal(await hb.beat({}, { force: true }), true);
  t = 9000;
  assert.equal(await hb.beat(), true);
  assert.deepEqual(writes, [0, 1000, 9000]);
});

test('a failing write is reported, not thrown — a full disk must not kill the indexer', async () => {
  const seen = [];
  const hb = createHeartbeat({
    dir: '/x', service: 'canary', staleAfterMs: 1,
    write: async () => { throw new Error('ENOSPC'); },
    onError: (e) => seen.push(e.message),
  });
  assert.equal(await hb.beat(), false);
  assert.deepEqual(seen, ['ENOSPC']);
});

test('a throttled beat that fails does not poison the throttle clock', async () => {
  let fail = true;
  let t = 0;
  const writes = [];
  const hb = createHeartbeat({
    dir: '/x', service: 'api', staleAfterMs: 1, minIntervalMs: 1000, now: () => t,
    write: async (p, r) => { if (fail) throw new Error('nope'); writes.push(r.ts); },
    onError: () => {},
  });
  assert.equal(await hb.beat(), false);
  fail = false;
  // Still inside minIntervalMs, but the failed attempt never counted — the retry writes.
  t = 10;
  assert.equal(await hb.beat(), true);
  assert.deepEqual(writes, [10]);
});

test('readHeartbeatFile: absent file is null, not an error', async () => {
  assert.equal(await readHeartbeatFile(join(tmpdir(), 'definitely-not-here.heartbeat.json')), null);
});

// ── overlapping writes: a caller may give up on a write and start another ──

/** A promise the test settles by hand, plus one that says the write has arrived at it. */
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

/** Replace one `node:fs/promises` function, for the writer under test too. Returns the undo. */
function patch(name, make) {
  const real = fsPromises[name];
  fsPromises[name] = make(real);
  syncBuiltinESMExports();
  return () => { fsPromises[name] = real; syncBuiltinESMExports(); };
}

/** Where a temp write can stall. Each takes the real writeFile and the gate to wait on. */
const STALLS = {
  'before its temp write': (writeFile, stuck) => async (...args) => {
    await stuck.wait();
    return writeFile(...args);
  },
  'part way through its temp write': (writeFile, stuck) => async (path, data) => {
    const handle = await open(path, 'w');
    try {
      await handle.write(data.slice(0, 20));
      await stuck.wait();
      await handle.write(data.slice(20));
    } finally {
      await handle.close();
    }
  },
  'between its temp write and the rename': (writeFile, stuck) => async (...args) => {
    await writeFile(...args);
    await stuck.wait();
  },
};

/** Stall the next temp write only; later ones run normally. */
function stallNextWrite(where) {
  const stuck = gate();
  let taken = false;
  const undo = patch('writeFile', (writeFile) => {
    const stalled = STALLS[where](writeFile, stuck);
    return (...args) => {
      if (taken) return writeFile(...args);
      taken = true;
      return stalled(...args);
    };
  });
  return { ...stuck, undo };
}

/** A heartbeat over the real writer, with a hand-moved clock and a detail that shows any mixing. */
async function withHeartbeat(fn, options = {}) {
  const dir = await tmp();
  const errors = [];
  const clock = { t: 0 };
  const hb = createHeartbeat({
    dir, service: 'api', staleAfterMs: 1000, now: () => clock.t,
    onError: (e) => errors.push(e.message), ...options,
  });
  // The record's length differs from beat to beat, so two records cannot overlay cleanly.
  const beatAt = (t) => { clock.t = t; return hb.beat({ pad: 'x'.repeat(200 - t / 10) }); };
  const onDisk = async () => (await readHeartbeatFile(hb.path))?.ts ?? null;
  const files = async () => (await readdir(dir)).sort();
  try {
    await fn({ dir, hb, errors, clock, beatAt, onDisk, files });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const ONLY_THE_HEARTBEAT = ['api.heartbeat.json'];
const bounded = { timeout: 5_000 };

for (const where of Object.keys(STALLS)) {
  test(`a write stalled ${where} does not replace a newer one when it finishes`, bounded, async () => {
    await withHeartbeat(async ({ errors, beatAt, onDisk, files }) => {
      const stuck = stallNextWrite(where);
      try {
        const older = beatAt(100);
        await stuck.reached;
        assert.equal(await beatAt(200), true, 'the newer write does not wait for the older one');
        assert.equal(await onDisk(), 200);
        stuck.release();
        assert.equal(await older, false, 'a superseded write wrote nothing');
        assert.equal(await onDisk(), 200);
        assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
        assert.deepEqual(errors, []);
      } finally {
        stuck.undo();
      }
    });
  });

  test(`a write stalled ${where} and then failing leaves the newer one and no temp file`, bounded, async () => {
    await withHeartbeat(async ({ errors, beatAt, onDisk, files }) => {
      const stuck = stallNextWrite(where);
      try {
        const older = beatAt(100);
        await stuck.reached;
        assert.equal(await beatAt(200), true);
        stuck.fail(new Error('late failure'));
        assert.equal(await older, false);
        assert.equal(await onDisk(), 200);
        assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
        assert.deepEqual(errors, ['late failure']);
      } finally {
        stuck.undo();
      }
    });
  });
}

/** Hold the first rename until released or failed; `count` is how many have been asked for. */
function stallFirstRename() {
  const stuck = gate();
  const renames = { count: 0 };
  const undo = patch('rename', (rename) => async (...args) => {
    renames.count += 1;
    if (renames.count === 1) await stuck.wait();
    return rename(...args);
  });
  return { ...stuck, renames, undo };
}

/** Wait for the write to reach the held rename; fail at once if it finishes some other way. */
const arrive = (stuck, pending) =>
  Promise.race([stuck.reached, pending.then(() => assert.fail('the write did not use an asynchronous rename'))]);

const REFUSED = 'an earlier heartbeat rename is still unfinished';

test('a write ready during a rename is refused at once, and leaves the throttle clock alone', bounded, async () => {
  await withHeartbeat(async ({ errors, beatAt, onDisk, files }) => {
    assert.equal(await beatAt(0), true);
    const stuck = stallFirstRename();
    try {
      const older = beatAt(1000);
      await arrive(stuck, older);
      assert.equal(await beatAt(2000), false);
      assert.deepEqual(errors, [REFUSED]);
      assert.deepEqual(await files(), [...ONLY_THE_HEARTBEAT, 'api.heartbeat.json.tmp'], 'only the held write has one');
      // Had the refused beat moved the clock to 2000, this one would be throttled and report nothing.
      assert.equal(await beatAt(1950), false);
      assert.deepEqual(errors, [REFUSED, REFUSED]);
      assert.equal(stuck.renames.count, 1, 'one rename in flight');
      stuck.release();
      assert.equal(await older, true);
      assert.equal(await onDisk(), 1000);
      assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
    } finally {
      stuck.undo();
    }
  }, { minIntervalMs: 1000 });
});

for (const [how, settle, landed, reported] of [
  ['works', (stuck) => stuck.release(), true, [REFUSED]],
  ['fails', (stuck) => stuck.fail(new Error('EPERM')), false, [REFUSED, 'EPERM']],
]) {
  test(`beats land again after a held rename ${how}`, bounded, async () => {
    await withHeartbeat(async ({ errors, beatAt, onDisk, files }) => {
      const stuck = stallFirstRename();
      try {
        const older = beatAt(100);
        await arrive(stuck, older);
        assert.equal(await beatAt(200), false);
        settle(stuck);
        assert.equal(await older, landed);
        assert.equal(await onDisk(), landed ? 100 : null);
        assert.equal(await beatAt(300), true);
        assert.equal(await onDisk(), 300);
        assert.deepEqual(errors, reported);
        assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
      } finally {
        stuck.undo();
      }
    });
  });
}

test('a superseded write stays quiet even while a rename is unfinished', bounded, async () => {
  await withHeartbeat(async ({ errors, beatAt, onDisk }) => {
    const slow = stallNextWrite('before its temp write');
    const oldest = beatAt(100);
    await slow.reached;
    assert.equal(await beatAt(200), true);
    const stuck = stallFirstRename();
    try {
      const newest = beatAt(300);
      await arrive(stuck, newest);
      slow.release();
      assert.equal(await oldest, false);
      assert.deepEqual(errors, []);
      stuck.release();
      assert.equal(await newest, true);
      assert.equal(await onDisk(), 300);
    } finally {
      stuck.undo();
      slow.undo();
    }
  });
});

test('two writes ready in the same tick make one rename', bounded, async () => {
  await withHeartbeat(async ({ errors, beatAt, onDisk }) => {
    const first = stallNextWrite('between its temp write and the rename');
    const older = beatAt(100);
    await first.reached;
    const second = stallNextWrite('between its temp write and the rename');
    const newer = beatAt(200);
    await second.reached;
    try {
      first.release();
      second.release();
      assert.deepEqual(await Promise.all([older, newer]), [true, false]);
      assert.equal(await onDisk(), 100);
      assert.deepEqual(errors, [REFUSED]);
    } finally {
      second.undo();
      first.undo();
    }
  });
});

test('order is by when a write started, so a clock stepped back changes nothing', bounded, async () => {
  await withHeartbeat(async ({ hb, clock, onDisk }) => {
    const beat = (t, options) => { clock.t = t; return hb.beat({}, options); };
    assert.equal(await beat(4000), true);
    const stuck = stallNextWrite('before its temp write');
    try {
      const older = beat(5000);
      await stuck.reached;
      // The clock has stepped back. The throttle holds a plain beat; a forced one is written.
      assert.equal(await beat(1000), false);
      assert.equal(await beat(1000, { force: true }), true);
      stuck.release();
      assert.equal(await older, false);
      assert.equal(await onDisk(), 1000);
    } finally {
      stuck.undo();
    }
    assert.equal(await beat(6000), true);
    assert.equal(await beat(2000, { force: true }), true, 'with nothing overlapping, too');
    assert.equal(await onDisk(), 2000);
  });
});

test('a temp name is not handed out again while its clean-up is unfinished', bounded, async () => {
  await withHeartbeat(async ({ errors, beatAt, onDisk, files }) => {
    const cleanup = gate();
    const undoRm = patch('rm', (rm) => async (path, ...rest) => {
      if (String(path).endsWith('.tmp')) await cleanup.wait();
      return rm(path, ...rest);
    });
    const undoFail = patch('writeFile', () => async () => { throw new Error('ENOSPC'); });
    let failed;
    try {
      failed = beatAt(100);
      await cleanup.reached;
    } finally {
      undoFail();
    }
    const stuck = stallNextWrite('between its temp write and the rename');
    try {
      const next = beatAt(200);
      await stuck.reached;
      cleanup.release();
      assert.equal(await failed, false);
      stuck.release();
      assert.equal(await next, true, 'its temp file was not removed by the other clean-up');
      assert.equal(await onDisk(), 200);
      assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
      assert.deepEqual(errors, ['ENOSPC']);
    } finally {
      stuck.undo();
      undoRm();
    }
  });
});

test('a superseded write does not move the throttle clock back', bounded, async () => {
  await withHeartbeat(async ({ beatAt, onDisk }) => {
    const stuck = stallNextWrite('between its temp write and the rename');
    try {
      const older = beatAt(100);
      await stuck.reached;
      assert.equal(await beatAt(1100), true);
      stuck.release();
      await older;
      assert.equal(await beatAt(1500), false, 'still throttled against the beat at 1100');
      assert.equal(await onDisk(), 1100);
    } finally {
      stuck.undo();
    }
  }, { minIntervalMs: 1000 });
});

test('an older write that finishes after a newer one failed still lands', bounded, async () => {
  await withHeartbeat(async ({ errors, beatAt, onDisk, files }) => {
    await beatAt(0);
    const stuck = stallNextWrite('before its temp write');
    try {
      const older = beatAt(100);
      await stuck.reached;
      const undo = patch('writeFile', () => async (path) => {
        const handle = await open(path, 'w');
        try { await handle.write('{"half'); } finally { await handle.close(); }
        throw new Error('ENOSPC');
      });
      try {
        assert.equal(await beatAt(200), false);
      } finally {
        undo();
      }
      assert.equal(await onDisk(), 0);
      assert.deepEqual(await files(), ONLY_THE_HEARTBEAT, 'the part-written temp file is removed');
      stuck.release();
      assert.equal(await older, true);
      assert.equal(await onDisk(), 100);
      assert.deepEqual(errors, ['ENOSPC']);
    } finally {
      stuck.undo();
    }
  });
});

test('a temp name still in use is not handed out after a lower one comes free', bounded, async () => {
  await withHeartbeat(async ({ errors, beatAt, onDisk, files }) => {
    const first = stallNextWrite('between its temp write and the rename');
    const oldest = beatAt(100);
    await first.reached;
    const second = stallNextWrite('between its temp write and the rename');
    const middle = beatAt(200);
    await second.reached;
    let third;
    try {
      first.release();
      assert.equal(await oldest, true);
      third = stallNextWrite('between its temp write and the rename');
      const newest = beatAt(300);
      await third.reached;
      second.release();
      assert.equal(await middle, true);
      assert.equal(await onDisk(), 200, 'it put its own record in place');
      third.release();
      assert.equal(await newest, true);
      assert.equal(await onDisk(), 300);
      assert.deepEqual(errors, []);
      assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
    } finally {
      third?.undo();
      second.undo();
      first.undo();
    }
  });
});

test('an older write still lands after a newer rename failed', bounded, async () => {
  await withHeartbeat(async ({ errors, beatAt, onDisk, files }) => {
    const slow = stallNextWrite('before its temp write');
    const older = beatAt(100);
    await slow.reached;
    const stuck = stallFirstRename();
    try {
      const newer = beatAt(200);
      await arrive(stuck, newer);
      stuck.fail(new Error('EPERM'));
      assert.equal(await newer, false);
      slow.release();
      assert.equal(await older, true);
      assert.equal(await onDisk(), 100);
      assert.deepEqual(errors, ['EPERM']);
      assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
    } finally {
      stuck.undo();
      slow.undo();
    }
  });
});

test('a superseded write has removed its temp file before beat() returns', bounded, async () => {
  await withHeartbeat(async ({ beatAt, onDisk, files }) => {
    const stuck = stallNextWrite('between its temp write and the rename');
    const cleanup = gate();
    let undoRm;
    try {
      let returned = false;
      const older = beatAt(100).finally(() => { returned = true; });
      await stuck.reached;
      assert.equal(await beatAt(200), true);
      undoRm = patch('rm', (rm) => async (path, ...rest) => {
        if (String(path).endsWith('.tmp')) await cleanup.wait();
        return rm(path, ...rest);
      });
      stuck.release();
      await Promise.race([cleanup.reached, older.then(() => assert.fail('beat() returned with no removal asked for'))]);
      await setImmediate(); // lets a beat() that did not wait for the removal return
      assert.equal(returned, false, 'beat() is still waiting for the removal');
      cleanup.release();
      assert.equal(await older, false);
      assert.equal(await onDisk(), 200);
      assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
    } finally {
      cleanup.release();
      undoRm?.();
      stuck.undo();
    }
  });
});

// Every order in which three overlapping writes can finish.
for (const order of [[1, 2, 3], [1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]]) {
  test(`three overlapping writes finishing in the order ${order.join(', ')} never go back in time`, bounded, async () => {
    await withHeartbeat(async ({ errors, beatAt, onDisk, files }) => {
      const writes = [];
      const undos = [];
      try {
        for (const n of [1, 2, 3]) {
          const stuck = stallNextWrite('part way through its temp write');
          undos.push(stuck.undo);
          const done = beatAt(n * 100);
          await stuck.reached;
          writes[n] = { stuck, done };
        }
        let newest = null;
        for (const n of order) {
          const lands = newest === null || n * 100 > newest;
          writes[n].stuck.release();
          assert.equal(await writes[n].done, lands, `write ${n}`);
          if (lands) newest = n * 100;
          assert.equal(await onDisk(), newest);
        }
        assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
        assert.deepEqual(errors, []);
      } finally {
        for (const undo of undos.reverse()) undo();
      }
    });
  });
}

test('writes that never finish do not hold up later beats, and their temp files are not shared', bounded, async () => {
  await withHeartbeat(async ({ beatAt, onDisk, files }) => {
    const first = stallNextWrite('part way through its temp write');
    const older = beatAt(100);
    await first.reached;
    const second = stallNextWrite('between its temp write and the rename');
    const middle = beatAt(200);
    await second.reached;
    try {
      assert.equal(await beatAt(300), true);
      assert.equal(await beatAt(400), true);
      assert.equal(await onDisk(), 400);
      assert.equal((await files()).length, 3, 'the heartbeat and one temp file per unfinished write');
    } finally {
      first.release();
      second.release();
      await Promise.all([older, middle]);
      second.undo();
      first.undo();
    }
    assert.equal(await onDisk(), 400);
    assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
  });
});

test('a write on its own reuses one temp name, so a crash leftover does not pile up', bounded, async () => {
  await withHeartbeat(async ({ hb, beatAt }) => {
    const seen = [];
    const undo = patch('writeFile', (writeFile) => (path, ...rest) => { seen.push(path); return writeFile(path, ...rest); });
    try {
      await beatAt(100);
      await beatAt(200);
    } finally {
      undo();
    }
    assert.deepEqual(seen, [`${hb.path}.tmp`, `${hb.path}.tmp`]);
  });
});

test('a failed rename is reported and leaves no temp file', bounded, async () => {
  await withHeartbeat(async ({ hb, errors, beatAt, files }) => {
    // A directory in the way makes the rename fail on every platform.
    await mkdir(hb.path);
    assert.equal(await beatAt(100), false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /rename/);
    assert.deepEqual(await files(), ONLY_THE_HEARTBEAT);
  });
});

test('a temp file that cannot be removed does not hide why the write failed', bounded, async () => {
  await withHeartbeat(async ({ errors, beatAt }) => {
    const undoWrite = patch('writeFile', () => async () => { throw new Error('ENOSPC'); });
    const undoRm = patch('rm', (rm) => async (path, ...rest) => {
      if (String(path).endsWith('.tmp')) throw new Error('cleanup failed');
      return rm(path, ...rest);
    });
    try {
      assert.equal(await beatAt(100), false);
      assert.deepEqual(errors, ['ENOSPC']);
    } finally {
      undoRm();
      undoWrite();
    }
  });
});
