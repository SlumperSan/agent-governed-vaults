// @ts-check
/**
 * Runnable canary entrypoint. Point it at a deployed testnet and it stays SILENT until something
 * is genuinely wrong: one line per signal TRANSITION (OK→ALERT, ALERT→OK, OK→DEGRADED), nothing
 * at all while every signal is healthy. The one exception is a NOTICE: a check with no subject in
 * this deployment states that once, on its first sighting, and is silent for good after it (see
 * `notApplicable()` in signal.mjs).
 *
 * STRICTLY READ-ONLY. It builds a viem *public* client (see reader.mjs) and issues only
 * eth_blockNumber / eth_getBlockByNumber / eth_call / eth_getLogs. It never sends a transaction,
 * never signs anything, and holds no key — there is no wallet client, no account, and no
 * PRIVATE_KEY read anywhere in packages/canary. It also never writes to the indexer's snapshot;
 * that file is opened read-only, and the canary's own transition state lives at its own path.
 *
 * Required env:
 *   RPC_URL                    Base (or Base Sepolia) HTTP RPC endpoint
 * Vault discovery (one of):
 *   STATE_PATH                 the indexer snapshot to read the vault set from
 *                              (default ./data/indexer-state.json)
 *   VAULTS                     comma-separated vault addresses, to run without an indexer.
 *                              NOTE: signals (c) and (d) need the indexer's projection — with
 *                              VAULTS only, they report DEGRADED rather than a false OK.
 * Optional env:
 *   OPERATOR_REGISTRY_ADDRESS  enables the fee-routing signal (skipped without it)
 *   EXTRA_OPERATOR_ADDRESSES   comma-separated extra operator addresses to treat as prohibited
 *   USDC_USD_FEED_ADDRESS      Chainlink USDC/USD reference feed for the depeg-reference signal
 *                              (G4). Defaults to the verified Base mainnet feed
 *                              (contracts/config/base-mainnet.json usdcReferenceFeeds.chainlinkUsdcUsd)
 *                              when CHAIN_ID is 8453, and to the Arc mainnet feed
 *                              (contracts/config/arc-mainnet.json chainlinkOracle.usdcPinNote) when
 *                              CHAIN_ID is 5042 — no Base Sepolia address is documented anywhere in
 *                              this repo, so none is guessed; on any other chain id the signal
 *                              reports `skipped` (a configuration fact) until this is set.
 *                              A chain default applies only when CHAIN_ID was EXPLICITLY set —
 *                              CHAIN_ID's own default is 8453, so an unset CHAIN_ID must not be
 *                              read as "this is mainnet".
 *   USDC_USD_FEED_MAX_AGE_SEC  (90000) how old that feed's reading may be before depeg-reference
 *                              calls itself BLIND rather than reporting a frozen $1.0000 as
 *                              in-band. 90,000 is ChainlinkOracle.MAX_HEARTBEAT, which clears the
 *                              Arc USDC/USD feed's measured heartbeat gaps of 86,400..86,467s.
 *                              `detail.ageSec` reports the observed age every sweep.
 *   PAGE_WEBHOOK_URL           POST one JSON body per PAGE-tier transition (Monitoring Gap
 *                              Analysis §2 G6 / §3 item 4): nav-backing, share-conservation,
 *                              fee-routing, exit-liveness ALERT, oracle-freshness ALERT, and
 *                              governance-watch ALERT (§3 item 5 puts it here in as many words:
 *                              "every occurrence PAGEs at SEV-2 during waking hours"). The
 *                              waking-hours half is the receiver's to implement; nothing in this
 *                              process knows the time of day or promises a response.
 *   LOG_WEBHOOK_URL            POST one JSON body per LOG-tier transition — everything else,
 *                              including every DEGRADED/DETECTOR BROKEN/NOTICE line and
 *                              feed-identity.
 *   ALERT_WEBHOOK_URL          back-compat fallback: used for whichever of PAGE_WEBHOOK_URL /
 *                              LOG_WEBHOOK_URL is unset. Set only this and behaviour is unchanged
 *                              from before tiering existed — every transition to one URL.
 *   DEADMAN_PING_URL           off-host dead-man's switch: pinged once per SUCCESSFUL sweep (e.g.
 *                              a Healthchecks.io-style check). Off by default when unset; a failed
 *                              ping is logged, never fatal. `ops-check` (packages/oplog) already
 *                              detects a dead canary but runs on the SAME host — this ping is the
 *                              thing that notices from outside it. The external account is a
 *                              human's to provision; this is only the code path that pings it.
 *   CANARY_TEST_ALERT_ON_START  '1'|'true' — fire one synthetic PAGE and one synthetic LOG
 *                              transition through the real sinks right after startup, before the
 *                              sweep loop begins, so alert plumbing is proven before the first
 *                              real page (security-ops.md §5.3). Also runnable on demand without
 *                              starting the loop: `node canary-runner.mjs test-alert`.
 *   CANARY_STATE_PATH (./data/canary-state.json)  transition state, so a restart does not re-page.
 *                              It also holds the aggregator identities `feed-identity` pinned on
 *                              first sight. Deleting it re-pins from whatever is live, so a swap
 *                              that happened while the canary was down is not narrated — the
 *                              decimals and denomination checks in that signal need no pin and
 *                              cover the harm either way.
 *   CHAIN_ID (8453)  CHAIN_NAME (base)  CONFIRMATIONS (5)
 *   CANARY_POLL_INTERVAL_MS (30000)  sweep cadence. Named apart from the indexer's
 *                              POLL_INTERVAL_MS because docker-compose feeds both services one
 *                              .env file, and a canary sweep is far heavier than an indexer poll.
 *   NAV_DIVERGENCE_BPS (50)    composition-divergence bar, 50 = 0.5%
 *   ORACLE_MIN_MARGIN (0)      RETIRED-ORACLE deployments only: alert when fresh-sources minus
 *                              quorum <= this. Inert against a ChainlinkOracle, which has no quorum.
 *   ORACLE_FEED_CADENCE_SECONDS (none)  ChainlinkOracle deployments only: comma-separated
 *                              address:seconds pairs giving each feed's OWN publish cadence — e.g.
 *                              0x4200…0006:1200,0xcbB7…33Bf:1200. No oracle exposes this on-chain
 *                              (it is Chainlink's off-chain publishing config, not contract state),
 *                              so it must be told; copy it from contracts/config/*.json's
 *                              chainlinkOracle.assets[].feedCadenceSeconds. Drives the early-warning
 *                              bar below — an asset left out of this map gets no derived warning.
 *   ORACLE_STALENESS_WARN_PCT (unset = derived)  ChainlinkOracle deployments only: MANUAL override
 *                              of the early-warning bar (% of heartbeat), which otherwise alerts
 *                              once a feed's answer has aged past the bar, BEFORE the breaker trips.
 *                              Left unset, the bar is DERIVED per asset from
 *                              ORACLE_FEED_CADENCE_SECONDS — on by default wherever the configured
 *                              heartbeat is comfortably wider than the feed's own cadence, off
 *                              (named why, in `detail.warnDisabledReason`) where it is not or where
 *                              no cadence is configured. A flat bar cannot be calibrated once for
 *                              every feed: a feed that updates only on its heartbeat sits near 100%
 *                              of it just before every scheduled publish, so a low flat bar pages on
 *                              healthy behaviour and gets the canary muted. Set this to override the
 *                              derivation either way, including `0` to force the warning off.
 *   LOG_LOOKBACK_BLOCKS (0)    on a cold start, how far back to scan for events. Also covers a
 *                              restart gap for module-events/fee-routing — set it to whatever
 *                              downtime you actually expect, or those signals see nothing older.
 *   MAX_LOG_SPAN_BLOCKS (2000) cap on one poll's getLogs range
 *   HEARTBEAT_MS (3600000)     periodically print a one-line "still watching" summary (to stdout,
 *                              via the same sink as a RECOVERED transition — never a page). Set to
 *                              0 to disable. The default is non-negotiable per security-ops.md
 *                              §5.2: with it off, a dead canary and a healthy protocol are the same
 *                              observation. This does NOT touch "silence means healthy" for
 *                              transition lines — that claim is about the per-signal ALERT/
 *                              RECOVERED/DEGRADED/NOTICE lines, which still say nothing while
 *                              every signal stays OK (a NOTICE is emitted once, then never again). The heartbeat is a separate, deliberately-noisy
 *                              liveness beat.
 *
 * Run: `RPC_URL=… STATE_PATH=… node packages/canary/src/canary-runner.mjs`
 */

import { fileURLToPath } from 'node:url';
import { loadSnapshot } from '../../indexer/src/store.mjs';
import { createCanaryStateWriter, loadCanaryState, verifyCanaryState, formatCanaryStateReport } from './state-file.mjs';
import { loggerFromEnv } from '../../oplog/src/logger.mjs';
import { createHeartbeat, defaultHeartbeatDir } from '../../oplog/src/heartbeat.mjs';
import { createShutdown } from '../../oplog/src/shutdown.mjs';
import { resolveDurabilityOptions } from '../../oplog/src/durable.mjs';
import { createChainReader } from './reader.mjs';
import { createTransitionTracker, formatLine } from './transitions.mjs';
import { createConsoleSink, createTieredWebhookSink, createDeadmanPing, emitAll } from './sinks.mjs';
import { VAULT_VIEWS } from './abis.mjs';
import { skipped, detectorBroken, alert, shortAddr } from './signal.mjs';
import { checkOracleSignals } from './signals/oracle-health.mjs';
import { checkFeedIdentity, applyIdentityObservations } from './signals/feed-identity.mjs';
import { checkNavBacking } from './signals/nav-backing.mjs';
import { checkShareConservation } from './signals/share-conservation.mjs';
import { checkExitLiveness } from './signals/exit-liveness.mjs';
import { checkModuleEvents } from './signals/module-events.mjs';
import { checkFeeRouting } from './signals/fee-routing.mjs';
import { checkGovernanceWatch } from './signals/governance-watch.mjs';
import { checkOperatorPower } from './signals/operator-power.mjs';
import { checkDepegReference, DEFAULT_MAX_AGE_SEC as DEPEG_DEFAULT_MAX_AGE_SEC } from './signals/depeg-reference.mjs';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const lc = (a) => (typeof a === 'string' ? a.toLowerCase() : a);
const list = (s) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

/**
 * Chainlink USDC/USD Data Feed, Base MAINNET — `contracts/config/base-mainnet.json`
 * `usdcReferenceFeeds.chainlinkUsdcUsd`, verified on-chain 2026-08-24 (see that file's
 * `verifiedOnChain` block). Used as the default for `USDC_USD_FEED_ADDRESS` ONLY when
 * `CHAIN_ID` resolves to 8453 (base-mainnet.json's own chainId) — see `resolveCanaryConfig`.
 * No Base Sepolia equivalent is documented in `contracts/config/base-sepolia.json` or
 * `contracts/config/deployments/base-sepolia.json`, so none is invented here; that chain gets
 * no default and `signals/depeg-reference.mjs` reports `skipped` until one is supplied.
 */
export const BASE_MAINNET_USDC_USD_FEED = '0x7e860098f58bbfc8648a4311b374b1d669a2bc6b';

/**
 * Chainlink USDC/USD Data Feed, Arc MAINNET (5042) — named in `contracts/config/arc-mainnet.json`
 * `chainlinkOracle.usdcPinNote`. It is deliberately not consumed on-chain (the oracle pins USDC at
 * par), which is exactly why the canary watches it. Defaulted ONLY when `CHAIN_ID` was explicitly
 * 5042. `runner.test.mjs` extracts the address from that config note and fails if this drifts.
 */
export const ARC_MAINNET_USDC_USD_FEED = '0x84ea90ac252dc437031461836db5164219147905';

/**
 * Parse + validate the canary config from a raw env object. Pure and testable (no I/O).
 * @param {Record<string,string|undefined>} env
 */
export function resolveCanaryConfig(env) {
  if (!env.RPC_URL) throw new Error('canary: missing required env: RPC_URL');

  // A typo must stop the process: NaN compares false against everything, so for some settings it
  // silently disarms the bound it was meant to set (a stale depeg feed would read as in band).
  const num = (k, d) => {
    if (env[k] == null || env[k] === '') return d;
    const n = String(env[k]).trim() ? Number(env[k]) : NaN; // Number() reads blank text as 0
    if (!Number.isFinite(n)) throw new Error(`canary: ${k} is not a number: ${env[k]}`);
    return n;
  };
  const vaults = list(env.VAULTS).map(lc);
  for (const v of vaults) {
    if (!ADDRESS_RE.test(v)) throw new Error(`canary: VAULTS contains a non-address entry: ${v}`);
  }
  const extraOperators = list(env.EXTRA_OPERATOR_ADDRESSES).map(lc);
  for (const a of extraOperators) {
    if (!ADDRESS_RE.test(a)) throw new Error(`canary: EXTRA_OPERATOR_ADDRESSES contains a non-address entry: ${a}`);
  }
  const operatorRegistry = env.OPERATOR_REGISTRY_ADDRESS ? lc(env.OPERATOR_REGISTRY_ADDRESS) : null;
  if (operatorRegistry && !ADDRESS_RE.test(operatorRegistry)) {
    throw new Error(`canary: OPERATOR_REGISTRY_ADDRESS is not a 20-byte address: ${operatorRegistry}`);
  }

  const chainId = num('CHAIN_ID', 8453);
  // Explicit override always wins. Left unset, default to the verified mainnet feed ONLY on
  // mainnet — see BASE_MAINNET_USDC_USD_FEED above for why no other chain gets one.
  //
  // `chainId` DEFAULTS to 8453, so "chainId === 8453" would also be true on a Sepolia deployment
  // that simply never set CHAIN_ID: the guard would then rest on the variable being SET rather than
  // on it being right, and hand the depeg signal a mainnet address with no code behind it — a
  // permanent DETECTOR BROKEN, re-asserted on the backoff forever, which is the muting failure this
  // package has already been bitten by twice (Review115 F13). `assertBoundToDeclaredChain()` (#284)
  // now refuses to start when CHAIN_ID disagrees with the RPC's eth_chainId, but an UNSET CHAIN_ID
  // is still just the default 8453, so require it to have been stated on purpose. The documented paths
  // all set it (.env.example, docker-compose's env_file, docs/RUNTIME.md, docs/RESTORE-DRILL.md);
  // an undocumented one now gets `skipped` with a reason instead of a wrong address.
  let usdcUsdFeed = null;
  if (env.USDC_USD_FEED_ADDRESS) {
    usdcUsdFeed = lc(env.USDC_USD_FEED_ADDRESS);
    if (!ADDRESS_RE.test(usdcUsdFeed)) {
      throw new Error(`canary: USDC_USD_FEED_ADDRESS is not a 20-byte address: ${usdcUsdFeed}`);
    }
  } else if (env.CHAIN_ID != null && env.CHAIN_ID !== '') {
    if (chainId === 8453) usdcUsdFeed = BASE_MAINNET_USDC_USD_FEED;
    else if (chainId === 5042) usdcUsdFeed = ARC_MAINNET_USDC_USD_FEED;
  }
  const usdcUsdFeedMaxAgeSec = num('USDC_USD_FEED_MAX_AGE_SEC', DEPEG_DEFAULT_MAX_AGE_SEC);

  // address:seconds pairs — the one fact no oracle exposes on-chain, so the derived early-warning
  // bar in signals/oracle-health.mjs has to be told it. An asset left out simply gets no derived
  // bar (reported, not silent — see `warnDisabledReason` on that signal).
  const oracleFeedCadenceSeconds = {};
  for (const entry of list(env.ORACLE_FEED_CADENCE_SECONDS)) {
    const [rawAddr, rawSec] = entry.split(':');
    if (!rawAddr || !ADDRESS_RE.test(rawAddr)) {
      throw new Error(`canary: ORACLE_FEED_CADENCE_SECONDS contains a non-address entry: ${entry}`);
    }
    const sec = Number(rawSec);
    if (!Number.isFinite(sec) || sec <= 0) {
      throw new Error(`canary: ORACLE_FEED_CADENCE_SECONDS has a non-positive/invalid cadence for ${rawAddr}: ${rawSec ?? ''}`);
    }
    oracleFeedCadenceSeconds[lc(rawAddr)] = sec;
  }

  const statePath = env.STATE_PATH || './data/indexer-state.json';
  const pollIntervalMs = num('CANARY_POLL_INTERVAL_MS', 30_000);
  return {
    rpcUrl: env.RPC_URL,
    chainId,
    chainName: env.CHAIN_NAME || 'base',
    statePath,
    canaryStatePath: env.CANARY_STATE_PATH || './data/canary-state.json',
    ...resolveDurabilityOptions(env),
    heartbeatDir: defaultHeartbeatDir({ ...env, STATE_PATH: statePath }),
    // Three missed sweeps, floored at 60s. A canary sweep is many RPC round-trips, so its
    // tolerance is looser than the indexer's on purpose.
    heartbeatStaleMs: Math.max(60_000, pollIntervalMs * 3),
    vaults,
    operatorRegistry,
    extraOperators,
    usdcUsdFeed,
    usdcUsdFeedMaxAgeSec,
    webhookUrl: env.ALERT_WEBHOOK_URL || null,
    // Tiered sinks (Monitoring Gap Analysis §2 G6 / §3 item 4). ALERT_WEBHOOK_URL is the
    // backwards-compatible fallback for whichever of these two is unset — resolved here so
    // `buildCanary` never has to know about the fallback rule.
    pageWebhookUrl: env.PAGE_WEBHOOK_URL || env.ALERT_WEBHOOK_URL || null,
    logWebhookUrl: env.LOG_WEBHOOK_URL || env.ALERT_WEBHOOK_URL || null,
    // Off-host dead-man's switch. Off by default: most deployments start before the external
    // monitor account exists (that account is a human's to provision, not this code's job).
    deadmanPingUrl: env.DEADMAN_PING_URL || null,
    testAlertOnStart: env.CANARY_TEST_ALERT_ON_START === '1' || env.CANARY_TEST_ALERT_ON_START === 'true',
    confirmations: num('CONFIRMATIONS', 5),
    pollIntervalMs,
    navDivergenceBps: num('NAV_DIVERGENCE_BPS', 50),
    oracleMinMargin: num('ORACLE_MIN_MARGIN', 0),
    oracleStalenessWarnPct: num('ORACLE_STALENESS_WARN_PCT', 0),
    // Distinguishes "unset" from "explicitly 0" without changing oracleStalenessWarnPct's type —
    // the derived default must apply when nothing was set, and must NOT apply (even to 0) when an
    // operator explicitly chose a value, including choosing to force it off.
    oracleStalenessWarnPctSet: env.ORACLE_STALENESS_WARN_PCT != null && env.ORACLE_STALENESS_WARN_PCT !== '',
    oracleFeedCadenceSeconds,
    logLookbackBlocks: num('LOG_LOOKBACK_BLOCKS', 0),
    maxLogSpanBlocks: num('MAX_LOG_SPAN_BLOCKS', 2000),
    // Non-negotiable per security-ops.md §5.2: off, a dead canary and a healthy protocol are the
    // same observation. `HEARTBEAT_MS=0` still disables it for anyone who explicitly opts out.
    heartbeatMs: num('HEARTBEAT_MS', 3_600_000),
  };
}

/**
 * Run every signal over every watched vault ONCE and return the flat result list.
 *
 * Pure over its inputs in the way that matters: it touches the chain only through the injected
 * `reader`, and reads the indexer projection only through the `state` object handed to it. A
 * signal that throws is converted into a DETECTOR BROKEN result rather than aborting the sweep —
 * one broken vault must not blind the operator to the other nine, and a check that threw must not
 * go quiet after a single line.
 *
 * @param {Object} ctx
 * @param {any} ctx.reader
 * @param {ReturnType<import('../../indexer/src/projections.mjs').emptyState>|null} ctx.state
 * @param {string[]} ctx.vaults
 * @param {ReturnType<typeof resolveCanaryConfig>} ctx.cfg
 * @param {{fromBlock:number, toBlock:number, nowSec:number}} ctx.window
 * @param {Record<string, any>} [ctx.identityPins] remembered aggregator identities, from the canary
 *        state file. Read-only in here; the caller folds this sweep's observations back in with
 *        `applyIdentityObservations` and persists the result.
 * @returns {Promise<import('./signal.mjs').SignalResult[]>}
 */
/**
 * Every SIGNAL name a sweep can emit — the ACTUAL universe the alert tiering in `sinks.mjs` has to
 * cover, declared next to the dispatch that produces it.
 *
 * `sinks.test.mjs` used to derive this from `readdir('src/signals/')`. A directory is a PROXY for
 * the universe, and it leaked in both directions: `vault-config` is emitted right here from no file
 * at all and had to be hand-added back in the test, while a file under `src/signals/<subdir>/` was
 * invisible to a non-recursive `readdir` and so fell through to LOG with a green suite (measured on
 * `c3c789ba`: 22 pass, 0 fail). Declaring the names where they are dispatched removes the proxy.
 *
 * This is a hand-written list, which is the thing that goes stale — so it is not trusted on its own.
 * `run()` below ASSERTS its name is in here, so a dispatch site added without a declaration throws
 * on the sweep that reaches it; and `sinks.test.mjs` cross-checks this set against the signal files
 * on disk in both directions, so a file and a declaration that disagree is a test failure. Neither
 * proxy is believed alone.
 * @type {ReadonlySet<string>}
 */
export const EMITTABLE_SIGNALS = new Set([
  'oracle-freshness', 'feed-identity', 'nav-backing', 'share-conservation', 'exit-liveness',
  'module-events', 'fee-routing',
  // Added on the rebase onto `protocol/main` @ bab5ee90. RECORDED RATHER THAN QUIETLY ADDED,
  // because it is the first data point on this list's real failure mode: `governance-watch` (#117)
  // landed on main roughly a day after this set was written, is dispatched through `run()` below,
  // and was not declared here. On the rebased tree that threw on EVERY sweep before this line was
  // added -- 24 of 286 canary tests red, `sweep.failed` in the runner log, nothing monitored. Loud,
  // which is the design working; but the cost of a declaration is that somebody must remember it,
  // and within 24 hours nobody did.
  'governance-watch',
  // The second data point on the same failure mode, and this time the guard caught it rather
  // than a reader. #126 landed EMITTABLE_SIGNALS while this branch was open; merging it forward
  // reddened `a healthy deployment produces ZERO alerts across every signal` with
  // "dispatched but not declared". That is the design working: a new signal cannot reach a sink
  // untiered. Both are tiered in sinks.mjs -- depeg-reference in PAGE_SIGNALS, operator-power in
  // CONDITIONAL_PAGE on detail.bar === 'critical'.
  'operator-power',
  'depeg-reference',
  // Not a file: synthesised below when a whole vault's config is unreadable.
  'vault-config',
]);

export async function collectSignals({ reader, state, vaults, cfg, window, identityPins = {} }) {
  const out = [];
  const { fromBlock, toBlock, nowSec } = window;

  for (const vault of vaults) {
    const projected = state?.vaults?.get(vault) ?? null;
    const shareBook = state?.shares?.get(vault) ?? null;

    /**
     * Run one signal, converting a thrown error into a result instead of losing the sweep.
     *
     * A check that THREW is a broken detector, not a degraded observation: nothing was measured and
     * nobody knows what is being missed. It is therefore marked `detectorBroken`, which the
     * transition tracker re-asserts on a backoff rather than reporting once and going quiet. That
     * quiet-after-one-line behaviour is precisely how the pre-C-6 oracle signal stayed dead through
     * an entire pivot.
     */
    const run = async (name, fn) => {
      // The declaration in `EMITTABLE_SIGNALS` is what `sinks.mjs` tiers against, so a dispatch site
      // that is not declared would emit a signal nobody assigned a severity to. Fail loudly on the
      // sweep that reaches it rather than routing it to LOG by default.
      if (!EMITTABLE_SIGNALS.has(name)) {
        throw new Error(`canary: signal '${name}' is dispatched but not declared in EMITTABLE_SIGNALS — add it there and give it a tier in sinks.mjs`);
      }
      try {
        out.push(...(await fn()));
      } catch (err) {
        out.push(detectorBroken({
          signal: name, vault,
          message: `${name} check ERRORED on vault ${shortAddr(vault)} and measured nothing: ${err?.message ?? err} — this vault is unmonitored for that signal, not healthy`,
          detail: { vault, error: String(err?.message ?? err) },
        }));
      }
    };

    // One config read per vault, shared by the signals that need it.
    let meta = null;
    try {
      const [oracle, usdc, creator, basketLength] = await Promise.all([
        reader.read(vault, VAULT_VIEWS, 'oracle'),
        reader.read(vault, VAULT_VIEWS, 'usdc'),
        reader.read(vault, VAULT_VIEWS, 'creator'),
        reader.read(vault, VAULT_VIEWS, 'basketLength'),
      ]);
      const assets = [];
      for (let i = 0; i < Number(basketLength); i += 1) {
        assets.push(await reader.read(vault, VAULT_VIEWS, 'basketAssets', [i]));
      }
      meta = { oracle, usdc, creator, assets };
    } catch (err) {
      out.push(detectorBroken({
        signal: 'vault-config', vault,
        message: `vault ${shortAddr(vault)} is unreadable at ${cfg.rpcUrl ? 'the configured RPC' : 'the injected client'}: ${err?.message ?? err} — EVERY signal for this vault is suspended, so it is entirely unmonitored`,
        detail: { vault, error: String(err?.message ?? err) },
      }));
      continue;
    }

    // Flavor-dispatched: ChainlinkOracle (the live post-C-6 stack) or the retired OracleAggregator.
    // An oracle that answers neither returns a DETECTOR BROKEN result rather than a silent skip.
    await run('oracle-freshness', () => checkOracleSignals({
      reader, vault, oracle: meta.oracle, assets: meta.assets, nowSec,
      minMargin: cfg.oracleMinMargin,
      // undefined (not cfg.oracleStalenessWarnPct's always-a-number default) when the operator
      // never set ORACLE_STALENESS_WARN_PCT, so the signal's derived default can apply — see
      // resolveWarnBar in signals/oracle-health.mjs.
      stalenessWarnPct: cfg.oracleStalenessWarnPctSet ? cfg.oracleStalenessWarnPct : undefined,
      cadenceByAsset: cfg.oracleFeedCadenceSeconds,
    }));

    // The other half of the oracle: not "is the price fresh" but "is it still the same feed, and
    // is it still scaled the way the immutable config assumed". Silent on a retired-aggregator
    // deployment, where no Chainlink proxy exists to drift.
    await run('feed-identity', () => checkFeedIdentity({
      reader, vault, oracle: meta.oracle, assets: meta.assets, pins: identityPins,
    }));

    await run('nav-backing', () => checkNavBacking({
      reader, vault, atBlock: toBlock, thresholdBps: cfg.navDivergenceBps,
    }));

    if (projected) {
      await run('share-conservation', () => checkShareConservation({
        reader, vault,
        projectedTotalShares: projected.totalShares,
        shareBook,
        atBlock: state?.lastBlock || undefined,
      }));
      await run('exit-liveness', () => checkExitLiveness({
        reader, vault, shareBook, creator: meta.creator,
      }));
    } else {
      // No projection for this vault. Say so — do NOT report these two as healthy.
      for (const name of ['share-conservation', 'exit-liveness']) {
        out.push(skipped({
          signal: name, vault,
          message: `${name} cannot run on vault ${shortAddr(vault)}: it is not in the indexer projection at ${cfg.statePath}. Point STATE_PATH at a caught-up indexer snapshot — this vault is unmonitored for that signal, not healthy`,
          detail: { vault, reason: 'no-projection' },
        }));
      }
    }

    await run('module-events', () => checkModuleEvents({ reader, vault, fromBlock, toBlock }));

    await run('fee-routing', () => checkFeeRouting({
      reader, vault, usdc: meta.usdc,
      operatorRegistry: cfg.operatorRegistry, extraOperators: cfg.extraOperators,
      fromBlock, toBlock,
    }));

    // Phase is read from Governance state against chain time; the window scan only attributes
    // the block/tx. Finds the Governance module through vault.governance(), so it needs no env.
    await run('governance-watch', () => checkGovernanceWatch({ reader, vault, fromBlock, toBlock, nowSec }));
    // G1: the operator's own governance/exit stake against proposalThresholdBps and
    // CREATOR_MIN_STAKE_BPS. `meta.creator` is the same read exit-liveness already shares.
    await run('operator-power', () => checkOperatorPower({ reader, vault, operator: meta.creator }));

    // G4: the vault's own oracle keeps pricing USDC at $1.00 regardless of what this reads —
    // there is no on-chain remedy, only the human de-list decision it exists to trigger.
    await run('depeg-reference', () => checkDepegReference({
      reader, vault, feed: cfg.usdcUsdFeed, chainId: cfg.chainId,
      nowSec, maxAgeSec: cfg.usdcUsdFeedMaxAgeSec,
    }));
  }

  return out;
}

/**
 * Build a wired (but not started) canary. Returns `runOnce()` for a single sweep and `start()`
 * for the forever loop.
 */
export async function buildCanary(cfg, { log, error, logger = loggerFromEnv('canary'), client, fetchImpl, now = () => new Date() } = {}) {
  // The transition lines ARE the product here, so they keep their own stdout/stderr split (`2>`
  // gives a pure alert feed). Left uninjected they now flow through the structured logger like
  // everything else; the tests inject plain string sinks and are unaffected.
  const line = log ?? logger.text('canary.transition');
  const errLine = error ?? logger.text('canary.transition', 'error');

  const reader = createChainReader({
    client, rpcUrl: cfg.rpcUrl, chainId: cfg.chainId, chainName: cfg.chainName,
  });

  // BEFORE the first sweep: prove the RPC is the chain CHAIN_ID names, or refuse to build (#204).
  // Every vault, operator and feed address this canary watches is chain-specific, so a canary
  // pointed at the wrong chain does not go quiet — it pages on the wrong chain's state, or reports
  // all-clear about vaults it never looked at. Raised here rather than from inside a read because
  // `read`/`tryRead` are fault-tolerant by design and would log this as one degraded field.
  await reader.assertBoundToDeclaredChain();

  const persisted = await loadCanaryState(cfg.canaryStatePath);
  const tracker = createTransitionTracker({ initial: persisted.transitions });
  let lastScannedBlock = persisted.lastScannedBlock ?? null;
  // Defaulted, not assumed: a state file written before this key existed is a legitimate input.
  let identityPins = persisted.feedIdentity ?? {};
  let poll = 0;

  const stateWriter = createCanaryStateWriter({
    path: cfg.canaryStatePath, backups: cfg.backups ?? 0, backupIntervalMs: cfg.backupIntervalMs ?? 0,
  });
  const heartbeat = createHeartbeat({
    dir: cfg.heartbeatDir ?? './data', service: 'canary',
    staleAfterMs: cfg.heartbeatStaleMs ?? 120_000,
    onError: (err) => logger.warn?.('heartbeat.failed', { error: String(err?.message ?? err) }),
  });

  const sinks = [createConsoleSink({ log: line, error: errLine })];
  if (cfg.pageWebhookUrl || cfg.logWebhookUrl) {
    sinks.push(createTieredWebhookSink({
      pageUrl: cfg.pageWebhookUrl, logUrl: cfg.logWebhookUrl, fetchImpl, onError: errLine,
    }));
  }
  const deadman = createDeadmanPing({ url: cfg.deadmanPingUrl, fetchImpl, onError: errLine });

  /** The vault set: explicit VAULTS if given, else every vault the indexer has projected. */
  async function resolveVaults() {
    if (cfg.vaults.length > 0) return { vaults: cfg.vaults, state: await tryLoadState() };
    const state = await tryLoadState();
    return { vaults: [...(state?.vaults?.keys() ?? [])], state };
  }

  async function tryLoadState() {
    try {
      return await loadSnapshot(cfg.statePath);
    } catch (err) {
      errLine(`canary: could not read the indexer snapshot at ${cfg.statePath}: ${err?.message ?? err}`);
      return null;
    }
  }

  /** One sweep: resolve the window, collect signals, emit only what changed, persist. */
  async function runOnce() {
    poll += 1;
    const head = await reader.headBlock();
    const toBlock = Math.max(0, head - cfg.confirmations);
    const fromBlock = lastScannedBlock != null
      ? Math.max(0, Math.min(lastScannedBlock + 1, toBlock))
      : Math.max(0, toBlock - cfg.logLookbackBlocks);
    const span = Math.min(toBlock - fromBlock, cfg.maxLogSpanBlocks);
    const windowFrom = toBlock - span;
    // After downtime the backlog can exceed one window. We scan the most recent MAX_LOG_SPAN_BLOCKS
    // and move on, which SKIPS the older blocks — the event signals (module-events, fee-routing)
    // never see them. Say so: a silent coverage gap is precisely what this package exists to
    // prevent, and an operator who sees this line can widen MAX_LOG_SPAN_BLOCKS or sweep the gap
    // by hand before it scrolls away.
    // governance-watch is NOT in that list on purpose: it reads the proposal's phase from state
    // and uses the window only for tx attribution, so THIS gap costs it a tx hash, not a page.
    // A SWEEP gap is the one that can cost it the page — a canary down across a whole lifecycle
    // sees every phase key OK before and OK after and emits nothing at all. That is what the
    // off-host dead-man ping covers; no state-poller can recover it.
    if (windowFrom > fromBlock) {
      errLine(`canary: event scan gap — blocks ${fromBlock}-${windowFrom - 1} (${windowFrom - fromBlock} blocks) were NOT scanned for ModuleCallFailed/SliceEscrowed/fee outflows. The backlog exceeded MAX_LOG_SPAN_BLOCKS=${cfg.maxLogSpanBlocks}; raise it or scan that range manually.`);
    }
    const nowSec = await reader.chainNow();

    const { vaults, state } = await resolveVaults();
    if (vaults.length === 0) {
      // Structured as well as printed: this is the state in which the canary is UP and watching
      // NOTHING, which is exactly the state an operator must be able to alert on from the log
      // stream (docs/RUNTIME.md §8.1). The dead-man ping is withheld for the same reason — see
      // `loop()`.
      logger.warn?.('sweep.no_vaults', { statePath: cfg.statePath, vaultsConfigured: cfg.vaults.length });
      errLine(`canary: no vaults to watch — set VAULTS, or point STATE_PATH at an indexer snapshot that has seen a VaultCreated (currently ${cfg.statePath}). The off-host dead-man ping is being WITHHELD until at least one vault is in scope, so the external monitor will go red rather than report a canary that is watching nothing.`);
      return { transitions: [], results: [], vaults: [] };
    }

    const results = await collectSignals({
      reader, state, vaults, cfg, identityPins,
      window: { fromBlock: windowFrom, toBlock, nowSec },
    });

    const transitions = tracker.observe(results, { poll, timestamp: now().toISOString() });
    // AFTER the transition is computed, never before: the alert for a swap is the comparison
    // against the OLD pin, and re-pinning first would compare the new identity against itself and
    // report nothing. Re-pinning here is also what makes a benign swap self-clear next sweep.
    identityPins = applyIdentityObservations(identityPins, results);
    await emitAll(sinks, transitions, { onError: errLine });

    lastScannedBlock = toBlock;
    await flush();
    return { transitions, results, vaults };
  }

  /**
   * Alert-delivery self-test (security-ops.md §5.3): "a webhook that 500s is logged and skipped;
   * the first real page must not be the first test." Fires one synthetic PAGE-tier transition and
   * one synthetic LOG-tier transition through the SAME sinks a real sweep uses — proving the
   * PAGE_WEBHOOK_URL / LOG_WEBHOOK_URL plumbing actually delivers before anything real depends on
   * it. Deliberately bypasses the tracker: this must never write to canary-state.json or it would
   * plant fake state that suppresses the next real transition for a colliding id.
   */
  async function testAlert() {
    const timestamp = now().toISOString();
    const pageResult = alert({
      signal: 'self-test', vault: 'self-test',
      message: 'canary alert self-test (PAGE tier) — no action required, this did not come from a real signal',
      detail: { tier: 'page', selfTest: true },
    });
    const logResult = skipped({
      signal: 'self-test', vault: 'self-test', key: 'log',
      message: 'canary alert self-test (LOG tier) — no action required, this did not come from a real signal',
      detail: { tier: 'log', selfTest: true },
    });
    const synthetic = [
      { id: pageResult.id, signal: pageResult.signal, vault: pageResult.vault, from: 'ok', to: 'alert', line: formatLine('alert', pageResult, timestamp), result: pageResult },
      { id: logResult.id, signal: logResult.signal, vault: logResult.vault, key: logResult.key, from: 'ok', to: 'skipped', line: formatLine('skipped', logResult, timestamp), result: logResult },
    ];
    await emitAll(sinks, synthetic, { onError: errLine });
    return synthetic;
  }

  /** Persist what the tracker knows right now. Called after every sweep, and on shutdown. */
  async function flush() {
    await stateWriter.save({ transitions: tracker.snapshot(), lastScannedBlock, feedIdentity: identityPins });
    return { tracked: tracker.size, lastScannedBlock, feedsPinned: Object.keys(identityPins).length };
  }

  const ac = new AbortController();
  /** @type {Promise<void>|null} */
  let running = null;

  async function loop(signal) {
    let lastHeartbeatLine = 0;
    for (;;) {
      if (signal.aborted) return;
      try {
        const { vaults } = await runOnce();
        // Only a SUCCESSFUL sweep counts as watching. A canary that cannot reach the RPC is not
        // monitoring anything and must not keep telling ops-check that it is — and, symmetrically,
        // must not ping the off-host dead-man's switch either.
        await heartbeat.beat({ vaults: vaults.length, tracked: tracker.size, notOk: tracker.unhealthy().length, lastScannedBlock });
        // ZERO vaults is a successful sweep of nothing: the RPC answered, no signal ran, no
        // transition could possibly fire. Pinging the off-host dead-man there would make the
        // EXTERNAL monitor — the one thing not on this host — report "alive" while the canary is
        // blind (missing snapshot, unset VAULTS, unmounted volume). So the ping is withheld and the
        // external check goes red, which is the correct alarm for "nobody is watching the chain".
        // The on-host heartbeat file is still written: `ops-check` reports process liveness, and
        // turning a configuration problem into a "canary process dead" page is Operations' call to
        // make, not this PR's.
        if (vaults.length > 0) await deadman.ping();
        if (cfg.heartbeatMs > 0 && Date.now() - lastHeartbeatLine >= cfg.heartbeatMs) {
          lastHeartbeatLine = Date.now();
          const bad = tracker.unhealthy();
          line(`canary heartbeat: ${vaults.length} vault(s), ${tracker.size} signal(s) tracked, ${bad.length} not OK${bad.length ? `: ${bad.map((b) => b.id).join(', ')}` : ''}`);
        }
      } catch (err) {
        // A poll failure is an RPC problem, not a protocol problem. Say so and keep watching.
        logger.warn?.('sweep.failed', { error: String(err?.message ?? err) });
        errLine(`canary poll error (will retry): ${err?.message ?? err}`);
      }
      await sleep(cfg.pollIntervalMs, signal);
    }
  }

  async function start({ signal } = {}) {
    if (signal) {
      if (signal.aborted) ac.abort();
      else signal.addEventListener('abort', () => ac.abort(), { once: true });
    }
    // Booleans, never the URLs: a Slack/PagerDuty webhook and a Healthchecks.io ping UUID are both
    // credentials, and this log stream is shipped off-host.
    logger.info?.('starting', {
      chainId: cfg.chainId, pollIntervalMs: cfg.pollIntervalMs, statePath: cfg.statePath,
      canaryStatePath: cfg.canaryStatePath, tracked: tracker.size, readOnly: true,
      pageWebhook: Boolean(cfg.pageWebhookUrl), logWebhook: Boolean(cfg.logWebhookUrl),
      deadman: deadman.enabled, testAlertOnStart: Boolean(cfg.testAlertOnStart),
      heartbeatMs: cfg.heartbeatMs,
    });
    line(`canary up: chain ${cfg.chainId}, read-only, polling every ${cfg.pollIntervalMs}ms. Silence means healthy.`);
    // A sink that is not configured is a sink that will not deliver, and the only moment anyone
    // reads these lines is the moment they start the service. Saying it once here is the difference
    // between "silence means healthy" and "silence means nothing was ever wired up".
    line(`canary sinks: PAGE webhook ${cfg.pageWebhookUrl ? 'configured' : 'NOT configured'}, LOG webhook ${cfg.logWebhookUrl ? 'configured' : 'NOT configured'}, off-host dead-man ${deadman.enabled ? 'configured' : 'NOT configured'}.`);
    if (!deadman.enabled) {
      errLine('canary: DEADMAN_PING_URL is unset — nothing OFF THIS HOST will notice if this canary or its host dies. ops-check runs on the same host and cannot cover that. Set it to a Healthchecks.io-style check URL (docs/CANARY.md §5.3).');
    }
    if (!cfg.pageWebhookUrl && !cfg.logWebhookUrl) {
      errLine('canary: neither PAGE_WEBHOOK_URL nor LOG_WEBHOOK_URL (nor the ALERT_WEBHOOK_URL fallback) is set — transitions go to the log and nowhere else. Nobody is being paged.');
    }
    if (cfg.testAlertOnStart) {
      // Compose runs this service under `restart: unless-stopped`. Left set in `.env`, this fires a
      // synthetic PAGE on every crash-restart, not once — loud here so it is not discovered by the
      // on-call rotation. See docs/CANARY.md §5.3.
      errLine('canary: CANARY_TEST_ALERT_ON_START is set — firing one synthetic PAGE and one synthetic LOG transition now. This fires on EVERY start, including every automatic restart under `restart: unless-stopped`; unset it once the self-test has passed.');
      await testAlert();
    }
    running = loop(ac.signal);
    return running;
  }

  /**
   * Stop cleanly: abort the sweep loop, wait for the in-flight sweep, then FLUSH the transition
   * state. Losing that file is not fatal but costs one duplicate page per still-firing signal on
   * the next start — precisely the noise an operator restarting a service does not need.
   */
  async function stop() {
    ac.abort();
    if (running) await running.catch(() => {});
    const flushed = await flush();
    logger.info?.('stopped', { ...flushed, canaryStatePath: cfg.canaryStatePath });
    return flushed;
  }

  return { reader, tracker, runOnce, start, stop, flush, heartbeat, deadman, testAlert, logger };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(finish, ms);
    function finish() {
      clearTimeout(t);
      // Removed explicitly: this sleeps once per sweep against a signal that lives as long as the
      // process, so leaving listeners attached would leak one per sweep forever.
      signal?.removeEventListener?.('abort', finish);
      resolve(undefined);
    }
    signal?.addEventListener('abort', finish, { once: true });
  });
}

// ── entrypoint ──
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const argv = process.argv.slice(2);
  // `verify` runs BEFORE config resolution, so it works with no RPC_URL and no env at all —
  // which is the state of the shell you are in when you need it.
  if (argv[0] === 'verify') {
    const path = argv[1] || process.env.CANARY_STATE_PATH || './data/canary-state.json';
    const report = await verifyCanaryState(path);
    (report.ok ? console.log : console.error)(formatCanaryStateReport(report));
    process.exit(report.ok ? 0 : 1);
  } else if (argv[0] === 'test-alert') {
    // On-demand alert-delivery self-test (security-ops.md §5.3): wires the real sinks from env,
    // fires one synthetic PAGE and one synthetic LOG transition through them, and exits — no
    // sweep loop, no chain read beyond what buildCanary itself needs. Never touches the tracker
    // or writes canary-state.json.
    const logger = loggerFromEnv('canary');
    try {
      const cfg = resolveCanaryConfig(process.env);
      const canary = await buildCanary(cfg, { logger });
      const synthetic = await canary.testAlert();
      console.log(`canary: alert self-test sent ${synthetic.length} synthetic transition(s) through the configured sinks (PAGE_WEBHOOK_URL=${cfg.pageWebhookUrl ? 'set' : 'unset'}, LOG_WEBHOOK_URL=${cfg.logWebhookUrl ? 'set' : 'unset'}) — verify they arrived before relying on this canary for the first real page.`);
      process.exit(0);
    } catch (err) {
      logger.error('test-alert.failed', { error: String(err?.message ?? err) });
      process.exit(1);
    }
  } else {
    const logger = loggerFromEnv('canary');
    try {
      const cfg = resolveCanaryConfig(process.env);
      const { start, stop } = await buildCanary(cfg, { logger });
      createShutdown({ log: logger })
        .onShutdown('canary.flush-transitions', stop)
        .install();
      await start();
    } catch (err) {
      logger.error('startup.failed', { error: String(err?.message ?? err) });
      process.exit(1);
    }
  }
}
