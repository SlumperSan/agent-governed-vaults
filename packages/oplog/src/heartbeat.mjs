// @ts-check
/**
 * Heartbeat files — how a service proves it is alive to something that is not itself.
 *
 * Each runtime process writes `<dir>/<service>.heartbeat.json` on every successful work cycle.
 * `ops-check.mjs` reads them and fails when one goes stale. A crashed process stops writing; a
 * WEDGED process — the one a `restart: unless-stopped` policy never notices — also stops writing,
 * which is the failure this exists to catch.
 *
 * The writer stamps its OWN `staleAfterMs`, because only the writer knows its cadence: the API
 * reloads every 5s, the indexer polls every 12s, the canary sweeps every 30s. The checker uses
 * that hint, so nobody has to keep three thresholds in sync by hand.
 *
 * Written with the same write-temp-then-rename discipline as the snapshot: a reader must never
 * see a torn heartbeat and conclude a healthy service is broken.
 *
 * Writes to one path may overlap: a caller can give up on a slow one and start another. Each
 * unfinished write has a temp file to itself, and a write that was started before one already in
 * place is dropped. "Older" means started earlier, so a clock stepped back does not stop the beats.
 * This holds within one process; two processes sharing a heartbeat path are not coordinated.
 */

import { writeFile, readFile, mkdir, rm } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Where a service's heartbeat lives. One directory for the whole stack (the shared volume). */
export function heartbeatPath(dir, service) {
  return join(dir, `${service}.heartbeat.json`);
}

/**
 * The default heartbeat directory: alongside the snapshot, so the shared volume that already
 * carries indexer state carries the heartbeats too and no new mount is needed.
 * @param {Record<string,string|undefined>} [env]
 */
export function defaultHeartbeatDir(env = {}) {
  return env.HEARTBEAT_DIR || dirname(env.STATE_PATH || './data/indexer-state.json');
}

/** Per path: writes started, the newest of them now in place, and the temp files in use. */
const writers = new Map();

/**
 * @returns {Promise<boolean>} false if a write started after this one is already in place, so
 *   nothing was written.
 */
export async function writeHeartbeatFile(path, rec) {
  let w = writers.get(path);
  if (!w) writers.set(path, (w = { started: 0, landed: 0, busy: new Set() }));
  const order = ++w.started;
  // The lowest free name: a lone writer always uses `<path>.tmp`, so what a crash leaves is reused.
  let slot = 0;
  while (w.busy.has(slot)) slot += 1;
  w.busy.add(slot);
  const tmp = slot === 0 ? `${path}.tmp` : `${path}.${slot}.tmp`;
  let renamed = false;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmp, JSON.stringify(rec), 'utf8');
    if (order < w.landed) return false;
    // Synchronous on purpose: no other write in this process can run between the check above and
    // the rename, and an asynchronous rename could still run after a newer one. The cost is that a
    // rename which hangs holds up the whole process.
    renameSync(tmp, path);
    renamed = true;
    w.landed = order;
    return true;
  } finally {
    if (!renamed) await rm(tmp, { force: true }).catch(() => {});
    w.busy.delete(slot);
  }
}

/** Read one heartbeat. Absent file → null (a service that has never started, not an error). */
export async function readHeartbeatFile(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * A per-service heartbeat writer.
 *
 * `beat()` never rejects: a full disk must not take down the indexer, and the resulting silence
 * is itself the alarm — ops-check sees the stale file either way. Failures go to `onError`.
 *
 * @param {Object} p
 * @param {string} p.dir
 * @param {string} p.service
 * @param {number} p.staleAfterMs      how long this service's own silence is tolerable
 * @param {number} [p.minIntervalMs]   floor between writes (a cold-start catch-up loop can tick fast)
 * @param {() => number} [p.now]
 * @param {number} [p.pid]
 * @param {(path:string, rec:object)=>Promise<void|boolean>} [p.write]  false: superseded, not written
 * @param {(err:any)=>void} [p.onError]
 */
export function createHeartbeat({
  dir, service, staleAfterMs, minIntervalMs = 0,
  now = () => Date.now(), pid = process.pid,
  write = writeHeartbeatFile, onError = () => {},
}) {
  const path = heartbeatPath(dir, service);
  let lastAt = -Infinity;

  return {
    path,
    service,
    /** @returns {Promise<boolean>} true iff a file was written this call. */
    async beat(detail = {}, { force = false } = {}) {
      const ts = now();
      if (!force && ts - lastAt < minIntervalMs) return false;
      try {
        const written = await write(path, { service, ts, iso: new Date(ts).toISOString(), pid, staleAfterMs, detail });
        // Superseded is not a failure: a newer record is on disk, so `onError` stays quiet.
        if (written === false) return false;
        lastAt = ts;
        return true;
      } catch (err) {
        onError(err);
        return false;
      }
    },
  };
}
