// @ts-check
/**
 * Persistence for the projection state: serialize (bigint- and Map-safe), snapshot to disk, and
 * resume from a cursor. The projection is a pure fold over events, so persistence = periodically
 * snapshot the folded state + remember (lastBlock, lastLogIndex); on restart, load the snapshot
 * and replay only newer logs.
 */

import { open, readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { emptyState, newVault } from './projections.mjs';
import { createRotatingWriter, listBackups } from '../../oplog/src/durable.mjs';

const VERSION = 1;

/** Convert the live state (Maps + bigints) into a JSON-serializable plain object. */
export function serializeState(state) {
  const mapEntries = (m, valFn = (v) => v) => [...m.entries()].map(([k, v]) => [k, valFn(v)]);
  const vault = (v) => ({
    ...v,
    totalShares: v.totalShares.toString(),
    idleUsdc: v.idleUsdc.toString(),
    capacityCapUsdc: v.capacityCapUsdc.toString(),
  });
  const op = (o) => ({
    ...o,
    lifetimeGainUsdc: o.lifetimeGainUsdc.toString(),
    lifetimeLossUsdc: o.lifetimeLossUsdc.toString(),
    lifetimeFeesUsdc: o.lifetimeFeesUsdc.toString(),
  });
  const prop = (p) => ({
    ...p,
    forWeight: p.forWeight.toString(),
    againstWeight: p.againstWeight.toString(),
    revealedWeight: p.revealedWeight.toString(),
    delegatedForWeight: p.delegatedForWeight === null ? null : p.delegatedForWeight.toString(),
  });
  return {
    version: VERSION,
    lastBlock: state.lastBlock,
    lastLogIndex: state.lastLogIndex,
    vaults: mapEntries(state.vaults, vault),
    operators: mapEntries(state.operators, op),
    shares: mapEntries(state.shares, (book) => mapEntries(book, (b) => b.toString())),
    proposals: mapEntries(state.proposals, prop),
    activeProposal: mapEntries(state.activeProposal),
    eventStats: mapEntries(state.eventStats),
    adapters: [...state.adapters],
    queuedExits: mapEntries(state.queuedExits, (members) => [...members]),
    // Same nested shape as `shares`, bigints as strings: vault -> [[member, "amount"], ...].
    queuedExitShares: mapEntries(state.queuedExitShares, (book) => mapEntries(book, (b) => b.toString())),
    // vault -> [member, ...] with an open DepositPending row; `pendingCount` equals its size.
    pendingMembers: mapEntries(state.pendingMembers, (members) => [...members]),
  };
}

/** Rebuild live state (Maps + bigints) from a serialized object. */
export function deserializeState(obj) {
  if (!obj || obj.version !== VERSION) throw new Error(`unsupported snapshot version: ${obj?.version}`);
  const s = emptyState();
  s.lastBlock = obj.lastBlock;
  s.lastLogIndex = obj.lastLogIndex;
  for (const [k, v] of obj.vaults) {
    // Restore every field of `newVault(k)` that the stored record does not carry a usable value
    // for. A JSON round-trip can degrade a field in exactly TWO ways and no others — `JSON.stringify`
    // OMITS a key whose value is `undefined`, and writes `null` for `NaN` and `±Infinity` — so
    // `rec[key] == null` (loose, catching both `undefined` and `null`) is EXHAUSTIVE over the
    // degraded shapes a snapshot can hold, not a sample of them.
    //
    // Spreading `{ ...newVault(k), ...v }` rescued only the ABSENT shape and was NOT the structural
    // migration it was documented as: a key present with `null` overwrites the default, so a
    // counter that went NaN before the snapshot was written (which is what the code shipped in #107
    // produces, and what is on protocol/main today) resumes as `null`. `null + 1` is 1, so the
    // counters silently restart; `Number.isFinite(null)` is false, so every derived metric is NaN;
    // and `BigInt(null)` THROWS, so the three bigint fields crash the resume outright.
    //
    // `parent` legitimately defaults to `null`, so coalescing to the default is a no-op there
    // rather than a special case.
    const base = newVault(k);
    const rec = { ...v };
    for (const key of Object.keys(base)) if (rec[key] == null) rec[key] = base[key];
    s.vaults.set(k, {
      ...rec,
      totalShares: BigInt(rec.totalShares),
      idleUsdc: BigInt(rec.idleUsdc),
      capacityCapUsdc: BigInt(rec.capacityCapUsdc),
    });
  }
  for (const [k, o] of obj.operators) {
    s.operators.set(Number(k), {
      ...o,
      lifetimeGainUsdc: BigInt(o.lifetimeGainUsdc),
      lifetimeLossUsdc: BigInt(o.lifetimeLossUsdc),
      lifetimeFeesUsdc: BigInt(o.lifetimeFeesUsdc),
    });
  }
  for (const [k, book] of obj.shares) {
    s.shares.set(k, new Map(book.map(([m, b]) => [m, BigInt(b)])));
  }
  for (const [k, p] of obj.proposals) {
    s.proposals.set(Number(k), {
      ...p,
      forWeight: BigInt(p.forWeight),
      againstWeight: BigInt(p.againstWeight),
      revealedWeight: BigInt(p.revealedWeight),
      // VO-2b, and it is deliberately a THIRD state rather than a number or a throw.
      //
      // A snapshot written before this field existed carries no record of how much of `forWeight`
      // was cranked, so 0n would silently report a sub-five proposal as clearing a stake majority
      // the contract refuses. The first revision of this line therefore threw — and that was an
      // OUTAGE, not a migration: proposals are never pruned, so any pre-VO-2b snapshot holding even
      // a settled proposal killed `buildIndexer` at startup, and `loadSnapshot` catches only ENOENT.
      // The comment a few lines below spells out that exact failure for the fields before this one;
      // this line was written without reading it.
      //
      // `null` means "the snapshot that produced this did not record it". It is not 0 and not an
      // error, every consumer already distinguishes absent from zero (`quorumReadout` reports the
      // sub-five regime as UNKNOWN rather than guessing), and `applyEvent` keeps it null once it is
      // null — a proposal whose cranked history is partly unrecorded can never be made exact by
      // adding the rest.
      delegatedForWeight: p.delegatedForWeight === undefined || p.delegatedForWeight === null
        ? null
        : BigInt(p.delegatedForWeight),
    });
  }
  for (const [k, pid] of obj.activeProposal) s.activeProposal.set(k, pid);
  // Absent on a snapshot written before these fields existed — default to empty rather than
  // throwing, so an older snapshot still resumes cleanly. VERSION deliberately stays at 1: the
  // guard above rejects any snapshot whose version is not exactly VERSION (`!==`, not `<`), so
  // bumping it would make every existing snapshot UNLOADABLE — `loadSnapshot` catches only ENOENT
  // and rethrows this, so `buildIndexer` dies at startup; `verifySnapshot` stamps `version: VERSION`
  // and would report every existing file UNUSABLE; docs/RUNTIME.md §8.3 says a schema refusal
  // like that hits every rung the same way, so restoring one fails identically and the only way out
  // is a rebuild from the factory deploy block. That is an outage, not a migration. These
  // defaults ARE the migration; the added fields are all additive and zero-valued.
  for (const [k, stat] of obj.eventStats ?? []) s.eventStats.set(k, stat);
  for (const a of obj.adapters ?? []) s.adapters.add(a);
  for (const [k, members] of obj.queuedExits ?? []) s.queuedExits.set(k, new Set(members));
  // Absent on a snapshot written before the queued-exit SIZES were folded. `queuedExits` above
  // still restores WHICH members are queued, so the Mode-F discriminator and the backlog survive
  // such a resume intact; only the per-member amount is unknown until that member's next event.
  //
  // "Unknown" is where it stops. This is the one added field whose empty default is not harmless,
  // because a missing per-member entry is indistinguishable from a zero one to anything that reads
  // the map alone — and a zero here means "nothing is locked" about a member `queuedExits` says IS
  // locked. So the absence is not filled in: `memberPosition` reads the pair (queued in the set,
  // no entry in this book) as "locked, amount unknown" and reports null with a note, rather than a
  // number it cannot support. That is why the missing map still does not need a VERSION bump — the
  // gap is DETECTABLE in place, so the in-place upgrade is graceful rather than merely quiet.
  for (const [k, book] of obj.queuedExitShares ?? []) {
    s.queuedExitShares.set(k, new Map(book.map(([m, b]) => [m, BigInt(b)])));
  }
  // `pendingMembers` is the one added field where an absent key must NOT default to empty, and it
  // is why this is a refusal rather than a quiet migration. A snapshot written before it existed
  // folded `pendingCount` with an unconditional decrement on every DepositActivated, so its count
  // can sit BELOW the number of open rows (never above), and a stored 0 does not prove there are no
  // open rows. Resuming with an empty set would make a still-open row's later DepositActivated skip
  // its decrement; resuming with a set rebuilt from the count is impossible (the members are not
  // recorded). Neither is correct, and a wrong count is silent. So a snapshot that has indexed
  // anything (lastBlock > 0) and lacks the field is refused, loudly, and must be rebuilt from the
  // start block. VERSION stays 1: this is an additive field, and a version bump would refuse the
  // same files with a less useful message. A snapshot with lastBlock 0 has folded no events and is
  // exactly the empty state, so it resumes.
  if (obj.pendingMembers === undefined) {
    if (obj.lastBlock > 0) {
      throw new Error(
        'snapshot predates the pendingMembers set (pendingCount fix): its pendingCount may be too low ' +
        'and the open pending deposits are not recorded; re-index from the start block instead of resuming',
      );
    }
  } else {
    for (const [k, members] of obj.pendingMembers) s.pendingMembers.set(k, new Set(members));
  }
  return s;
}

/** Atomically snapshot state to `path` (write-temp-then-rename, so a crash never truncates). */
export async function saveSnapshot(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(serializeState(state)), 'utf8');
  await rename(tmp, path);
}

/**
 * `saveSnapshot` plus a time-spaced backup ring (oplog/durable.mjs). Atomicity survives a crash;
 * the ring survives a write that succeeded and was wrong. Returns an object whose `save(state)`
 * replaces `saveSnapshot` in the daemon.
 * @param {{path:string, backups?:number, backupIntervalMs?:number, now?:() => number}} p
 */
export function createSnapshotWriter({ path, backups = 0, backupIntervalMs = 0, now }) {
  const writer = createRotatingWriter({ path, backups, backupIntervalMs, now, serialize: (st) => JSON.stringify(serializeState(st)) });
  return {
    path,
    backups,
    get backupCount() { return writer.backupCount; },
    save: (state) => writer.write(state),
  };
}

/**
 * Read a snapshot and its modified time through one open handle, so both describe the same version
 * of the file. Null when the file is absent.
 */
export async function readSnapshot(path) {
  let file;
  try {
    file = await open(path, 'r');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  let raw, mtimeMs;
  try {
    ({ mtimeMs } = await file.stat());
    raw = await file.readFile('utf8');
  } finally {
    await file.close();
  }
  // Parsed after the close, so the handle is not held while a large file is decoded.
  return { state: deserializeState(JSON.parse(raw)), mtimeMs };
}

/** Load a snapshot, or return a fresh empty state if the file is absent. */
export async function loadSnapshot(path) {
  return (await readSnapshot(path))?.state ?? emptyState();
}

/** The resume cursor an indexer should poll *after*. */
export function resumeCursor(state) {
  return { fromBlock: state.lastBlock === 0 && state.lastLogIndex === -1 ? 0 : state.lastBlock + 1 };
}

/**
 * Read a snapshot and report what is in it, WITHOUT starting a poller or touching an RPC.
 *
 * This is the after-the-incident question — "is this file usable, and how far behind is it?" —
 * and answering it must not require the six env vars a running indexer needs, nor risk a process
 * that starts indexing from a cursor you were about to reject. Backups are summarised alongside,
 * because the next question is always "restore from which one?".
 *
 * @param {string} path
 * @param {{keep?:number}} [opts]
 */
export async function verifySnapshot(path, { keep = 5 } = {}) {
  const report = { path, ok: false, exists: false, bytes: null, mtime: null, version: VERSION, error: null,
    lastBlock: null, lastLogIndex: null, counts: null, backups: [] };
  try {
    report.backups = await summariseBackups(path, keep);
  } catch (err) {
    report.backups = [];
  }
  let st;
  try {
    st = await stat(path);
  } catch (err) {
    report.error = err && err.code === 'ENOENT'
      ? `no snapshot at ${path} — a fresh indexer would start from START_BLOCK`
      : String(err?.message ?? err);
    return report;
  }
  report.exists = true;
  report.bytes = st.size;
  report.mtime = new Date(st.mtimeMs).toISOString();
  report.ageSec = Math.round((Date.now() - st.mtimeMs) / 1000);
  try {
    const state = deserializeState(JSON.parse(await readFile(path, 'utf8')));
    report.lastBlock = state.lastBlock;
    report.lastLogIndex = state.lastLogIndex;
    report.resumeFrom = resumeCursor(state).fromBlock;
    report.counts = countState(state);
    report.ok = true;
  } catch (err) {
    report.error = String(err?.message ?? err);
  }
  return report;
}

/** The per-collection tallies an operator compares against a backup before restoring. */
export function countState(state) {
  let holders = 0;
  for (const book of state.shares.values()) holders += book.size;
  return {
    vaults: state.vaults.size,
    operators: state.operators.size,
    proposals: state.proposals.size,
    shareBooks: state.shares.size,
    holders,
    activeProposals: state.activeProposal.size,
    adapters: state.adapters.size,
  };
}

/** Backups with their own cursor, so "which one do I roll back to" is answerable at a glance. */
async function summariseBackups(path, keep) {
  const out = [];
  for (const b of await listBackups(path, keep)) {
    const row = { ...b, ok: false, lastBlock: null, counts: null, error: null };
    try {
      const state = deserializeState(JSON.parse(await readFile(b.path, 'utf8')));
      row.ok = true;
      row.lastBlock = state.lastBlock;
      row.counts = countState(state);
    } catch (err) {
      row.error = String(err?.message ?? err);
    }
    out.push(row);
  }
  return out;
}

/** Render a verify report for a terminal. Exit code comes from `report.ok`. */
export function formatSnapshotReport(report) {
  const lines = [];
  if (!report.exists || !report.ok) {
    lines.push(`snapshot ${report.path}: UNUSABLE — ${report.error}`);
  } else {
    const c = report.counts;
    lines.push(`snapshot ${report.path}: OK`);
    lines.push(`  cursor      lastBlock=${report.lastBlock} lastLogIndex=${report.lastLogIndex} → resumes from block ${report.resumeFrom}`);
    lines.push(`  counts      vaults=${c.vaults} operators=${c.operators} proposals=${c.proposals} shareBooks=${c.shareBooks} holders=${c.holders} activeProposals=${c.activeProposals} adapters=${c.adapters}`);
    lines.push(`  file        ${report.bytes} bytes, written ${report.mtime} (${report.ageSec}s ago)`);
  }
  if (report.backups.length === 0) {
    lines.push('  backups     none on disk (SNAPSHOT_BACKUPS=0, or none taken yet)');
  } else {
    lines.push(`  backups     ${report.backups.length} (newest first)`);
    for (const b of report.backups) {
      lines.push(b.ok
        ? `    .${b.n}  lastBlock=${b.lastBlock} vaults=${b.counts.vaults} ${b.bytes} bytes  ${b.mtime}`
        : `    .${b.n}  UNREADABLE — ${b.error}  (${b.bytes} bytes, ${b.mtime})`);
    }
  }
  return lines.join('\n');
}
