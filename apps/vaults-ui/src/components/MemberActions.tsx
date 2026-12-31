import { useEffect, useState } from 'react';
import type { Address } from 'viem';
import { termsTextSha256, TERMS_VERSION } from '@rwally/terms';
import { hasAcceptedCurrentTerms, recordTermsAcceptance } from '../lib/terms-acceptance';
import { TermsClickwrap } from './TermsClickwrap';
import {
  actions,
  bpsPct,
  canReveal,
  canSign,
  classifyDepositStatus,
  creatorGateRefusal,
  exitFeeCeiling,
  formatUnits,
  isSeeded,
  parseUnits,
  previewExit,
  SEEDED_ADDRESSES,
  shortAddress,
  sizeForecast,
  USDC_SCALAR,
  usdcShort,
  type DepositStatus,
  type ExitFeeCeiling,
  type ExitPreview,
  type Refusal,
  type SizeForecast,
  type Vault,
  type VaultActions,
  type VoteCustodyState,
} from '../lib/atlas';
import {
  readDepositStatusInputs,
  readExitGateInputs,
  readHasPendingExecution,
  readMemberShares,
  readPoolSizeImpactInputs,
  readVaultAddresses,
  readVoteCustody,
  sendCommitVote,
  sendDeposit,
  sendRequestExit,
  sendRevealVote,
  v3FactoryAddressFromEnv,
  type ExitGateInputs,
  type PoolSizeImpactInputs,
} from '../lib/chain-actions';
import { useSettled } from '../lib/live-vaults';
import { afterTx, readClient, samePair, txSignal } from '../lib/post-tx';
import { confirmTx, replacedLine, submittedLine, unconfirmedLine } from '../lib/tx-status';
import { CONNECT_PROMPT_DEPOSITS_CLOSED, depositsClosedNotice } from '../lib/vault-policy';
import { useWallet } from '../lib/wallet';

/** Real wall-clock seconds, computed locally rather than threaded in as a prop — `App.tsx` passes
 * its own `Math.floor(Date.now() / 1000)` down to `ProposalPanel`/`Holdings` for the same reason:
 * every reader of "now" in this app is the real clock, not a fixture's frozen one, since plan item
 * 0.7 removed the last fixture (`apps/web/src/fixtures.mjs`'s `NOW` constant) from this workspace. */
const nowSec = () => Math.floor(Date.now() / 1000);

const UNKNOWN_REFUSAL: Refusal = {
  kind: 'unknown',
  code: null,
  reason: 'Not yet read from chain — do not sign against this until it resolves.',
};

interface Props {
  readonly vault: Vault;
}

const isAddress = (s: string): s is Address => /^0x[0-9a-fA-F]{40}$/.test(s);

/** One `{busy, message, error}` triple per action, so one flow's spinner never shows on another's
 * button and one flow's error never blocks a different one from being tried. */
interface FlowState {
  readonly busy: boolean;
  readonly message: string | null;
  readonly error: string | null;
}
const IDLE: FlowState = { busy: false, message: null, error: null };

/**
 * A write's hash only proves the wallet broadcast it. This shows the pending line, waits for the
 * receipt, and only then shows `done` (receipt status success) or the revert error (receipt status
 * reverted). `done` receives the MINED hash (`outcome.hash`), which differs from the broadcast
 * hash when the wallet repriced the transaction. A receipt wait that could not settle is neither: the member is pointed at the hash.
 * A mined revert undoes the call's state changes and still charges the network fee.
 */
async function settleFlow(
  publicClient: Parameters<typeof confirmTx>[0],
  set: (s: FlowState) => void,
  label: string,
  hash: `0x${string}`,
  done: (minedHash: string) => string,
  action: string,
): Promise<boolean> {
  set({ busy: true, message: submittedLine(label, hash), error: null });
  const outcome = await confirmTx(publicClient, hash);
  if (outcome.state === 'confirmed') {
    set({ busy: false, message: done(outcome.hash), error: null });
    return true;
  }
  if (outcome.state === 'reverted') {
    const approval = action === 'deposit' ? ' The USDC approval from the first step still stands.' : '';
    set({ busy: false, message: null, error: `The ${action} reverted on chain (${outcome.hash}), so it had no effect. The network fee was still charged.${approval}` });
  } else if (outcome.state === 'replaced') {
    set({ busy: false, message: replacedLine(label, hash), error: null });
  } else {
    set({ busy: false, message: unconfirmedLine(label, hash, outcome.detail), error: null });
  }
  return false;
}

/**
 * Deposit, vote (commit then reveal), and exit — the three signed flows this card adds. Deliberately
 * NOT part of `ProposalPanel.tsx` (a concurrent PR touches that file's delegated-weight rendering)
 * or `Holdings.tsx`/`VaultList.tsx` — a sibling panel, mounted once per selected vault in App.tsx.
 *
 * Reads (vault addresses, share balance, vote-commit state) happen against the LIVE connected
 * chain via `chain-actions.ts`'s own `publicClient` — a SEPARATE viem client from the one
 * `src/lib/live-vaults.ts` builds for the read-only vault list, bound to whatever chain the
 * connected wallet is actually on rather than the fixed `VITE_RPC_URL` that page reads through.
 * Plan item 0.7 (merged into this branch after this component was written) means the `vault` prop
 * below is no longer fixture data either, so both halves of this page now agree with the chain —
 * this component's own reads were never the part that needed catching up.
 */
export function MemberActions({ vault }: Props) {
  const { status, address, publicClient, walletClient } = useWallet();
  const connected = status === 'connected' && !!address && !!walletClient;
  const vaultAddr = vault.address;
  // Per-vault policy (vault-policy.ts): non-null when this app no longer offers deposits into this
  // vault. Gates ONLY the deposit surface below; exit, vote, claims and every read are untouched.
  const closedNotice = depositsClosedNotice(vaultAddr);

  const [addrs, setAddrs] = useState<{ usdc: Address; governance: Address } | null>(null);
  const [addrErr, setAddrErr] = useState<string | null>(null);

  const [deposit, setDeposit] = useState<FlowState>(IDLE);
  const [depositInput, setDepositInput] = useState('');

  const [exit, setExit] = useState<FlowState>(IDLE);
  const [exitInput, setExitInput] = useState('');
  const [shares, setShares] = useState<bigint | null>(null);
  const [pendingExecution, setPendingExecution] = useState<boolean | null>(null);
  const [exitGate, setExitGate] = useState<ExitGateInputs | null>(null);

  const [depositStatus, setDepositStatus] = useState<DepositStatus | null>(null);
  // Changes when a transaction settles; the member reads below depend on it.
  const settled = useSettled();

  // Terms of Use clickwrap (card #214). `termsHash` is null until `termsTextSha256()` resolves —
  // renderToString/first paint never has it, so `termsAccepted` must stay false (never true) while
  // it is null: an unresolved hash is not a reason to skip the check, the same "unread is not
  // clean" rule every chain-backed gate in this file already follows.
  const [termsHash, setTermsHash] = useState<string | null>(null);
  const [termsAccepted, setTermsAccepted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    termsTextSha256().then((h) => {
      if (!cancelled) setTermsHash(h);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Re-checked whenever the connected address or the resolved hash changes — a wallet switch
  // must re-evaluate against ITS OWN stored acceptance, not carry over the previous address's.
  useEffect(() => {
    setTermsAccepted(hasAcceptedCurrentTerms(address ?? null, TERMS_VERSION, termsHash));
  }, [address, termsHash]);

  function handleAcceptTerms() {
    if (!address || termsHash == null) return;
    recordTermsAcceptance(address, TERMS_VERSION, termsHash);
    setTermsAccepted(true);
  }

  const [commit, setCommit] = useState<FlowState>(IDLE);
  const [support, setSupport] = useState(true);
  const [custody, setCustody] = useState<VoteCustodyState | null>(null);
  const [custodyErr, setCustodyErr] = useState<string | null>(null);
  const [reveal, setReveal] = useState<FlowState>(IDLE);

  // The deposit/exit size-impact notice (#183). `null` until read; `{ok:false}` on any read
  // failure — both render the qualitative-only notice, never a stale or fallback figure.
  const [poolInputs, setPoolInputs] = useState<PoolSizeImpactInputs | null>(null);

  // Live reads, refreshed whenever the connected member or the selected vault changes. Every read
  // here is independent at the TOP level — one of these four calls failing never blocks the
  // others. readExitGateInputs carries the same independence one level DEEPER, across its own
  // seven reads; see its call site below.
  useEffect(() => {
    if (!connected || !address || !isAddress(vaultAddr)) {
      setAddrs(null);
      setShares(null);
      setPendingExecution(null);
      setCustody(null);
      setExitGate(null);
      setDepositStatus(null);
      return;
    }
    let cancelled = false;
    // Not before the last receipt's block: a lagging node must not answer with old balances.
    readClient(publicClient, settled.block)
      .then((publicClient) => {
        if (cancelled) return;
        readVaultAddresses(publicClient, vaultAddr)
          .then((a) => {
            if (cancelled) return;
            // Same pair keeps the same object: a new one re-runs the vote-custody effect below,
            // which asks the wallet for a signature.
            setAddrs((prev) => samePair(prev, a));
            setAddrErr(null);
          })
          .catch((e: unknown) => { if (!cancelled) setAddrErr(e instanceof Error ? e.message : String(e)); });
        readMemberShares(publicClient, vaultAddr, address as Address)
          .then((s) => { if (!cancelled) setShares(s); })
          .catch(() => { if (!cancelled) setShares(null); });
        // Feeds creatorGateRefusal/exitFeeCeiling (wallet-refusals.mjs). readExitGateInputs resolves
        // each of its seven reads independently (Promise.allSettled) and nulls only the ones that
        // actually failed, so one reverting call (an older vault, a transient RPC error) narrows the
        // refusal check's confidence for that ONE field rather than for the whole exit gate — the
        // .catch below is only the outer fallback for readExitGateInputs itself throwing.
        readExitGateInputs(publicClient, vaultAddr, address as Address)
          .then((g) => { if (!cancelled) setExitGate(g); })
          .catch(() => { if (!cancelled) setExitGate(null); });
        readDepositStatusInputs(publicClient, vaultAddr, address as Address)
          .then((d) => {
            if (cancelled) return;
            setDepositStatus(classifyDepositStatus({
              pendingAmountUsdc: d.pendingAmountUsdc,
              availableAt: d.availableAt,
              sharesOf: d.sharesOf,
              now: nowSec(),
            }));
          })
          .catch(() => { if (!cancelled) setDepositStatus(null); });
      })
      .catch(() => {
        if (cancelled) return;
        setShares(null);
        setExitGate(null);
        setDepositStatus(null);
      });
    return () => { cancelled = true; };
  }, [connected, address, vaultAddr, publicClient, settled]);

  // Governance address arrives one read later than the vault's own address, so pending-execution
  // and vote-custody reads run once it is known.
  useEffect(() => {
    if (!connected || !address || !addrs || !isAddress(vaultAddr)) return;
    let cancelled = false;
    readHasPendingExecution(publicClient, addrs.governance, vaultAddr)
      .then((v) => { if (!cancelled) setPendingExecution(v); })
      .catch(() => { if (!cancelled) setPendingExecution(null); });
    const pid = vault.proposal?.pid;
    if (pid == null || !walletClient) return;
    setCustodyErr(null);
    readVoteCustody(publicClient, walletClient, address as Address, addrs.governance, vaultAddr, pid)
      .then((s) => { if (!cancelled) setCustody(s); })
      .catch((e: unknown) => { if (!cancelled) setCustodyErr(e instanceof Error ? e.message : String(e)); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, address, addrs, vaultAddr, vault.proposal?.pid, publicClient, walletClient]);

  // The size-impact notice's own pool read (#183) — deliberately independent of the member reads
  // above: it needs the vault's USDC address (from `addrs`, once known) and the basket asset, but
  // nothing member-scoped and nothing oracle-scoped. It runs even while `vault.frozen` — the pool
  // itself is not frozen, only the oracle is (see the `preview`/`exitAmountsForPool` split below).
  // Scoped to v1's one-basket-leg shape; a future multi-asset vault has no single pool to ask.
  const basketLeg = vault.basket.length === 1 ? vault.basket[0] : null;
  const otherAsset = basketLeg && isAddress(basketLeg.address) ? basketLeg.address : null;
  useEffect(() => {
    if (!addrs || !otherAsset) { setPoolInputs(null); return; }
    let cancelled = false;
    const factory = v3FactoryAddressFromEnv();
    readPoolSizeImpactInputs(publicClient, factory, addrs.usdc, otherAsset)
      .then((r) => { if (!cancelled) setPoolInputs(r); })
      .catch(() => { if (!cancelled) setPoolInputs({ ok: false }); });
    return () => { cancelled = true; };
  }, [addrs, otherAsset, publicClient]);

  if (!isAddress(vaultAddr)) {
    return (
      <section className="panel">
        <h2>Act</h2>
        <p className="note tag-warn">Fixture vault address is not a real on-chain address — nothing here can sign against it.</p>
      </section>
    );
  }

  // The figures read before the transaction are not current after it, whatever its outcome:
  // drop them (unread blocks the next signature) and read again.
  function rereadAfterTx(block: bigint | null) {
    setShares(null);
    setDepositStatus(null);
    setExitGate(null);
    txSignal.emit(block);
  }

  async function handleDeposit() {
    if (closedNotice !== null) return;
    if (!connected || !walletClient || !address) return;
    const parsed = parseUnits(depositInput, 6, { unit: 'USDC' });
    if (!parsed.ok) { setDeposit({ busy: false, message: null, error: parsed.error }); return; }
    setDeposit({ busy: true, message: 'Approving…', error: null });
    try {
      const r = await sendDeposit(publicClient, walletClient, address as Address, vaultAddr as Address, parsed.value);
      const ok = await afterTx(publicClient, async (publicClient) => await settleFlow(publicClient, setDeposit, 'deposit', r.depositHash, (h) => `Deposited. approve ${r.approvalHash} · deposit ${h}`, 'deposit'), rereadAfterTx);
      if (ok) setDepositInput('');
    } catch (e) {
      setDeposit({ busy: false, message: null, error: e instanceof Error ? e.message : String(e) });
    }
  }

  async function handleExit() {
    if (!connected || !walletClient || !address) return;
    const parsed = parseUnits(exitInput, 18, { unit: 'shares' });
    if (!parsed.ok) { setExit({ busy: false, message: null, error: parsed.error }); return; }
    setExit({ busy: true, message: null, error: null });
    try {
      const r = await sendRequestExit(publicClient, walletClient, address as Address, vaultAddr as Address, parsed.value);
      const ok = await afterTx(publicClient, async (publicClient) => await settleFlow(publicClient, setExit, 'requestExit', r.exitHash, (h) => `Exit requested. requestExit ${h}`, 'exit request'), rereadAfterTx);
      if (ok) setExitInput('');
    } catch (e) {
      setExit({ busy: false, message: null, error: e instanceof Error ? e.message : String(e) });
    }
  }

  async function handleCommit() {
    if (!connected || !walletClient || !address || !addrs || vault.proposal == null) return;
    setCommit({ busy: true, message: null, error: null });
    try {
      const r = await sendCommitVote(publicClient, walletClient, address as Address, addrs.governance, vaultAddr as Address, vault.proposal.pid, support);
      await settleFlow(publicClient, setCommit, 'commitVote', r.commitHash, (h) => `Committed ${support ? 'FOR' : 'AGAINST'}. commitVote ${h}`, 'vote commit');
    } catch (e) {
      setCommit({ busy: false, message: null, error: e instanceof Error ? e.message : String(e) });
    }
  }

  async function handleReveal() {
    if (!connected || !walletClient || !address || !addrs || vault.proposal == null || !custody) return;
    setReveal({ busy: true, message: null, error: null });
    try {
      const r = await sendRevealVote(publicClient, walletClient, address as Address, addrs.governance, vault.proposal.pid, custody);
      await settleFlow(publicClient, setReveal, 'revealVote', r.revealHash, (h) => `Revealed. revealVote ${h}`, 'vote reveal');
    } catch (e) {
      setReveal({ busy: false, message: null, error: e instanceof Error ? e.message : String(e) });
    }
  }

  const disabled = !connected;

  // VaultCore._deposit (VaultCore.sol:451): `require(pendingDeposit[msg.sender].amountUsdc == 0,
  // PendingExists())` — a SECOND deposit while one is already escrowed in the four-hour
  // observation window always reverts, contract-first, regardless of amount. Block it in the UI
  // rather than let a member pay gas to learn it. Also block while the read is missing or
  // 'unknown' — an unread pending-deposit state must never resolve to "go ahead and deposit".
  const depositBlocked =
    depositStatus == null ||
    depositStatus.state === 'unknown' ||
    depositStatus.state === 'waiting' ||
    depositStatus.state === 'available' ||
    // FROZEN, read straight off the vault prop rather than through `vaultActions` below — so this
    // refusal survives a failed exit-side read (`queuedExitShares`, `shares`) that nulls the
    // verdict object entirely. A refusal that disappears because an unrelated call reverted is the
    // same defect as a caveat that disappears. `VaultCore._deposit` calls `navWad()`
    // UNCONDITIONALLY (VaultCore.sol:434), above the `capacityCapUsdc != 0` branch, so this
    // reverts on every vault while frozen — including an uncapped one with no capacity check to
    // run. vault-state.mjs's own reason text attributes the read to the capacity check; that is
    // true of a capped vault and understates the reach.
    vault.frozen;

  // The exit shares typed so far — 0n (not a parse failure) once nothing/invalid is entered, so
  // an empty box reads as "burns nothing" rather than falling through to `creatorGateRefusal`'s
  // own unread-input branch, which is reserved for a chain read that failed, not for user input
  // that has not been typed yet.
  const exitParsed = parseUnits(exitInput, 18, { unit: 'shares' });
  const burnShares = exitParsed.ok ? exitParsed.value : 0n;
  // exitGate's own fields are independently nullable (see readExitGateInputs) — passed straight
  // through rather than gated on "every field present", because creatorGateRefusal/exitFeeCeiling
  // already resolve to 'unknown' only for the specific missing field, not for the whole check.
  const creatorGate: Refusal = exitGate
    ? creatorGateRefusal({
        creator: exitGate.creator,
        member: address,
        sharesOf: exitGate.sharesOf,
        totalShares: exitGate.totalShares,
        nonCreatorMemberCount: exitGate.nonCreatorMemberCount,
        burnShares,
      })
    : UNKNOWN_REFUSAL;
  const exitFee: ExitFeeCeiling | null = exitGate
    ? exitFeeCeiling({
        exitFeeMaxBps: exitGate.exitFeeMaxBps,
        exitFeeDecayPeriodSec: exitGate.exitFeeDecayPeriod,
        tenureSec: exitGate.lastDepositTime == null ? null : BigInt(nowSec()) - exitGate.lastDepositTime,
      })
    : null;
  // The frozen/Mode-F/queued-exit refusal (vault-state.mjs's `actions().exit`) — the same module
  // apps/web/index.html has always refused against, unwired here until now. `vault.frozen` is a
  // live navWad()-revert read (chain-reader.mjs), never the tri-state "cannot be read" apps/web's
  // event-derived path has to allow for — this app's `Vault.frozen` is always a known boolean, so
  // there is no freeze-unknown case to preserve here (unlike a frozen-vs-unknown notice on the
  // metered API path). `null` until `exitGate`/`shares`/`queuedExitShares` resolve, deliberately:
  // a fact built from a still-loading read (e.g. `isMember` defaulting to `shares > 0n` on a null
  // `shares`, or `hasQueuedExit` defaulting to `false` on a FAILED `queuedExitShares` read) would
  // silently misclassify a real member, or a real already-queued exit, as a known-clean state
  // rather than as "not yet known" — a failed read is not an absence, and treating it as one is
  // the same shape as every other disclosure-that-vanishes defect this repo keeps re-finding.
  const vaultActions: VaultActions | null =
    exitGate && shares !== null && exitGate.queuedExitShares !== null
      ? actions({
          frozen: vault.frozen,
          attested: vault.attested,
          exitMode: pendingExecution === true ? 'F' : pendingExecution === false ? 'I' : 'unknown',
          isMember: shares > 0n,
          // TRUTHFUL, not placeholders. `capacityCapUsdc` is not sourced by this app at all
          // (atlas.ts says why), so capacity here is genuinely UNDETERMINABLE — and
          // `{capacityFull: false, capacityKnown: false}` is exactly how vault-view.mjs's own
          // `vaultView` encodes that pair (`capacityFull: cap.capped && cap.determinable && ...`
          // is necessarily false whenever `determinable` is), not a default standing in for a
          // number nobody read.
          hasPendingDeposit: depositStatus?.state === 'waiting' || depositStatus?.state === 'available',
          pendingMatured: depositStatus?.state === 'available',
          capacityFull: false,
          capacityKnown: false,
          hasQueuedExit: exitGate.queuedExitShares > 0n,
          walletConnected: connected,
        })
      : null;
  // The one case `vaultActions === null` needs its OWN stated reason rather than a silent
  // disabled button: `exitGate` resolved (so `creatorGate`'s own UNKNOWN_REFUSAL message, which
  // covers "exitGate is still null", does not fire) but `queuedExitShares` specifically failed.
  const queuedExitUnread = exitGate !== null && shares !== null && exitGate.queuedExitShares === null;
  // What the member would actually RECEIVE (P-O12) — mirrors VaultCore._settleExit/_exitFeeBps
  // term for term; see exit-preview.mjs for the fee-as-a-range rule and the SV-5 scope note. Only
  // computed once `shares` has resolved: `previewExit` treats a missing memberShares as an input
  // error ("cannot preview this exit"), which would be the wrong message for "not read yet" — the
  // same absent-vs-unknown distinction every other read in this component already keeps.
  //
  // ONE previewExit call, UNCONDITIONAL on `vault.frozen` — feeds both the settlement table below
  // (`preview`, still withheld while frozen, see the gate right after this) and the size-impact
  // notice's exit-side TOKEN AMOUNT (below), which needs no price/oracle read at all (see
  // exit-preview.mjs: a basket leg's `amount` is computed from balances/shares/fee-bps alone) and
  // so must stay available while frozen — the POOL is not frozen, only the oracle is. Kept as one
  // call site rather than two: apps/vaults-ui/test/exit-preview-wired.test.mjs's own mutation
  // guard checks that removing THE previewExit call removes all of them.
  const exitAmounts: ExitPreview | null =
    exitGate && shares !== null
      ? previewExit({
          burnShares,
          memberShares: shares,
          totalShares: vault.totalShares,
          idleUsdc: vault.idleUsdc,
          // exit-preview.mjs wants `decimals`; this app's live basket carries `assetUnit`
          // instead (VaultCore.sol:118, `assetUnit[a] = 10 ** ad` -- read off the contract rather
          // than trusted from the token's own decimals()). Always an exact power of ten, so
          // log10 recovers it exactly for every decimals count this basket can hold.
          basket: vault.basket.map((leg) => ({
            symbol: leg.symbol,
            balance: leg.balance,
            priceWad: leg.priceWad,
            decimals: Math.round(Math.log10(Number(leg.assetUnit))),
          })),
          costBasisUsdc: exitGate.costBasisUsdc,
          exitFeeMaxBps: exitGate.exitFeeMaxBps,
          exitFeeDecayPeriodSec: exitGate.exitFeeDecayPeriod,
          tenureSec: exitGate.lastDepositTime == null ? null : nowSec() - Number(exitGate.lastDepositTime),
        })
      : null;
  // EXPLICITLY gated on `!vault.frozen`, not left to fall out of pricing. `previewExit` itself has
  // no `frozen` parameter — it degrades a null-priced leg into `valueComplete:false`, which today
  // happens to cover a frozen vault only because this basket is a single asset (cirBTC): the one
  // stale leg's `priceWad` goes null, so the total suppresses itself. That is a correct answer for
  // the wrong reason. `usdcPay` and any OTHER, still-healthy leg's value are computed from balances
  // and prices that have nothing to do with `frozen` and would render as confident numbers next to
  // a button `vaultActions.exit` has already refused — add a second basket asset whose oracle is
  // still fresh and the accidental coverage stops covering the leg that IS fresh, no test would
  // catch it, and the preview starts asserting a settlement the contract would revert. apps/web's
  // own dialog avoids this the same way, one level up: `openExit` never renders the exit surface
  // at all unless `x.actions.exit.available` (index.html:1019-1020) — this is that same gate,
  // applied here instead of at a dialog boundary this component does not have.
  const preview: ExitPreview | null = vault.frozen ? null : exitAmounts;
  const previewLeg = (min: bigint | null, max: bigint, fmt: (n: bigint) => string) =>
    min === null || min === max ? fmt(max) : `${fmt(min)} to ${fmt(max)}`;

  // ── size-impact notice (#183) ── computed live every render from `poolInputs` (one pool read,
  // shared by both sides) and whatever the member has typed so far. Deposit and exit are two
  // INDEPENDENT calls into the same pure `sizeForecast` — never one derived from the other by a
  // ratio (see apps/web/src/size-impact.mjs's header and 2026-09-19-corridor-moved-... finding).
  const depositParsedForPool = parseUnits(depositInput, 6, { unit: 'USDC' });
  const depositAmountRaw = depositParsedForPool.ok && depositParsedForPool.value > 0n ? Number(depositParsedForPool.value) : null;
  const depositForecast: SizeForecast | null =
    poolInputs?.ok
      ? sizeForecast({
          liquidity: poolInputs.liquidity,
          sqrtPriceX96: poolInputs.sqrtPriceX96,
          currentTick: poolInputs.currentTick,
          // Deposit gives USDC in: price rises when USDC is token1, falls when USDC is token0.
          direction: poolInputs.usdcIsToken0 ? -1 : 1,
          tokenInIsToken0: poolInputs.usdcIsToken0,
          ticks: poolInputs.depositTicks,
          requestedAmountInRaw: depositAmountRaw,
        })
      : null;

  // The exit side's SIZE is the cirBTC token amount from `exitAmounts` above (computed
  // unconditionally on `vault.frozen`, unlike `preview`) — never a USDC-equivalent figure derived
  // through navPerShareWad/the oracle, which prices through a DIFFERENT basis than the pool and is
  // exactly the ratio-shaped error the finding retracted.
  const exitTokenAmountRaw =
    exitAmounts?.ok && exitAmounts.slices.length === 1 && exitAmounts.slices[0]
      ? Number(exitAmounts.slices[0].amount)
      : null;
  const exitForecast: SizeForecast | null =
    poolInputs?.ok
      ? sizeForecast({
          liquidity: poolInputs.liquidity,
          sqrtPriceX96: poolInputs.sqrtPriceX96,
          currentTick: poolInputs.currentTick,
          // Exit gives the OTHER asset in: exactly the opposite direction from deposit.
          direction: poolInputs.usdcIsToken0 ? 1 : -1,
          tokenInIsToken0: !poolInputs.usdcIsToken0,
          ticks: poolInputs.exitTicks,
          requestedAmountInRaw: exitTokenAmountRaw,
        })
      : null;
  // DEPOSIT is a FORECAST, never a quote — "a deposit like this would move price by roughly X%
  // today", never "your deposit will do X" — the deposit size
  // warning is notice-only (decided 2026-09-18). An IMMEDIATE exit is a genuine quote ("this exit would move..."); a QUEUED
  // exit (this vault's Mode F, see `pendingExecution` above) takes the deposit's forecast wording
  // and re-renders after settlement with what actually happened — the settlement side of that is
  // the existing `preview`/`pendingExecution` machinery above, unchanged by this notice.
  const sizeImpactNotice = (forecast: SizeForecast | null, kind: 'deposit' | 'exit-quote' | 'exit-forecast') => {
    if (!poolInputs) return <p className="note dim">Pool price-impact read has not resolved yet.</p>;
    if (!poolInputs.ok || !forecast || !forecast.ok) {
      return <p className="note dim">Price impact could not be read from the cirBTC/USDC pool — no figure shown.</p>;
    }
    if (forecast.pastEdge) {
      return (
        <p className="note tag-warn">
          This size is past where this notice can still verify the pool&rsquo;s depth — the impact could be
          material. No number is shown here because none can be trusted at this size.
        </p>
      );
    }
    if (forecast.impactFrac === null) {
      // A pool read resolved but no size has been entered/derived yet — nothing to estimate.
      return null;
    }
    const pct = (forecast.impactFrac * 100).toFixed(forecast.impactFrac < 0.01 ? 3 : 2);
    const sentence =
      kind === 'deposit' || kind === 'exit-forecast'
        ? <>a {kind === 'deposit' ? 'deposit' : 'exit'} like this would move the cirBTC/USDC pool&rsquo;s price by roughly{' '}
            <strong>{pct}%</strong> today &mdash; realised later, at a depth not yet knowable, since liquidity and spot both drift.</>
        : <>this exit would move the cirBTC/USDC pool&rsquo;s price by roughly <strong>{pct}%</strong> right now, in this transaction.</>;
    // Escalating in prominence by size; the deposit size warning is notice-only
    // (decided 2026-09-18) — never a gate, so this is the ONLY mitigation and its prominence is
    // load-bearing. Only classes styles.css actually defines: `dim` (calm/info) below 1%,
    // default `note` tone from 1%, `tag-warn` (the same strong tone the frozen/queued-exit
    // notices above already use) from 3%.
    const className = forecast.impactFrac >= 0.03 ? 'note tag-warn' : forecast.impactFrac >= 0.01 ? 'note' : 'note dim';
    return <p className={className}>{sentence}</p>;
  };

  return (
    <section className="panel">
      <h2>Act</h2>
      {!connected ? <p className="note">{closedNotice !== null ? CONNECT_PROMPT_DEPOSITS_CLOSED : 'Connect a wallet to deposit, vote, or exit.'}</p> : null}
      {addrErr ? <p className="note tag-warn">Could not read this vault&rsquo;s USDC/governance addresses: {addrErr}</p> : null}

      <h3>Deposit</h3>
      {/* Card 218: the most important disclosure on this page. Always rendered, never behind a
       * wallet, freeze or deposit state; test/btc-exposure-disclosure.test.mjs asserts that.
       * "cirBTC" is literal because this app serves one vault (its basket is cirBTC); the same
       * test pins .env.example to that one vault, so serving another vault reds it first. */}
      <p className="note"><strong>What your USDC becomes.</strong> This vault invests members&rsquo; USDC in cirBTC, a wrapped Bitcoin token, and only when a member vote passes. The part of the vault held in cirBTC rises and falls with Bitcoin&rsquo;s price, so your shares do too. USDC the vault has not invested does not.</p>
      {closedNotice !== null ? (
        // Owner decision 2026-10-18 (vault-policy.ts): the deposit surface below is not rendered for
        // a vault this app no longer offers deposits into. Not a disabled button: nothing here can
        // be clicked into an approval. test/deposits-closed.test.mjs pins this branch.
        <p className="note tag-warn" data-testid="deposits-closed-notice">{closedNotice}</p>
      ) : (
      <>
      {connected ? (
        <TermsClickwrap
          checked={termsAccepted}
          disabled={termsHash == null}
          onAccept={handleAcceptTerms}
        />
      ) : null}
      <div className="act-row">
        <input
          type="text"
          inputMode="decimal"
          placeholder="USDC amount"
          value={depositInput}
          disabled={disabled || deposit.busy}
          onChange={(e) => setDepositInput(e.target.value)}
        />
        <button
          type="button"
          className="btn"
          // termsAccepted gates the FIRST deposit signature from this wallet (card #214). Front-end
          // only, by the card's own copy rule — VaultCore.deposit takes no terms-acceptance
          // parameter and never will; this disables the button, it does not touch the contract.
          disabled={disabled || deposit.busy || !addrs || depositBlocked || !termsAccepted}
          onClick={() => void handleDeposit()}
        >
          {deposit.busy ? 'Depositing…' : 'Deposit'}
        </button>
      </div>
      {/* Above the fold, never collapsible, never a gate — the notice is the entire mitigation
          for depth risk here (no deposit cap), so its prominence is load-bearing. The
          deposit size warning is notice-only by the 2026-09-18 decision. */}
      {sizeImpactNotice(depositForecast, 'deposit')}
      <p className="note dim">
        Two signatures: an ERC-20 approve, then <code>deposit(amountUsdc)</code>. A first-time deposit escrows for a
        4-hour observation window before it mints shares — it does not mint immediately (VaultCore.sol:54).
      </p>
      {vault.frozen ? (
        // The refusal states its reason, same rule as the exit button's. Wording comes from
        // vault-state.mjs's own `actions().deposit` verdict rather than a second copy written
        // here, so this app and apps/web never say different things about the same refusal —
        // the `frozen === true` branch sits above every capacity/pending branch in that chain,
        // so it is the one this renders and the facts below it cannot change the answer.
        <p className="note tag-warn">
          {vaultActions?.deposit.reason ??
            'Frozen — the deposit reads NAV to price the vault, and NAV is unavailable while the oracle is stale.'}
        </p>
      ) : null}
      </>
      )}
      {depositStatus ? (
        <p
          className={
            depositStatus.state === 'unknown' || depositStatus.state === 'waiting' || depositStatus.state === 'available'
              ? 'note tag-warn'
              : 'note dim'
          }
        >
          {depositStatus.label}. {depositStatus.detail}
        </p>
      ) : (
        <p className="note dim">Deposit status has not been read yet.</p>
      )}
      {deposit.message ? <p className="note mono">{deposit.message}</p> : null}
      {deposit.error ? <p className="note tag-warn">{deposit.error}</p> : null}

      <h3>Vote</h3>
      {vault.proposal == null ? (
        <p className="note">No open proposal.</p>
      ) : (
        <>
          {custodyErr ? <p className="note tag-warn">Could not read vote status: {custodyErr}</p> : null}
          {custody?.status === 'revealed' ? (
            <p className="note">Already revealed {custody.support ? 'FOR' : 'AGAINST'}.</p>
          ) : custody?.status === 'ready' ? (
            <>
              <p className="note">
                A commit exists and re-derives to <strong>{custody.support ? 'FOR' : 'AGAINST'}</strong>. Ready to reveal — the
                salt was re-derived from your wallet signature, not read from storage.
              </p>
              <button type="button" className="btn" disabled={disabled || reveal.busy || !canReveal(custody)} onClick={() => void handleReveal()}>
                {reveal.busy ? 'Revealing…' : 'Reveal'}
              </button>
            </>
          ) : custody?.status === 'mismatch' ? (
            <p className="note tag-warn">{custody.detail}</p>
          ) : custody?.status === 'none' || custody == null ? (
            <div className="act-row">
              <label>
                <input type="radio" name="support" checked={support} onChange={() => setSupport(true)} disabled={disabled} /> For
              </label>
              <label>
                <input type="radio" name="support" checked={!support} onChange={() => setSupport(false)} disabled={disabled} /> Against
              </label>
              <button type="button" className="btn" disabled={disabled || commit.busy || !addrs} onClick={() => void handleCommit()}>
                {commit.busy ? 'Committing…' : 'Commit'}
              </button>
            </div>
          ) : (
            <p className="note dim">Reading vote status…</p>
          )}
          <p className="note dim">
            The reveal salt is derived from a wallet signature, not stored — reload this page, reconnect the same
            wallet, and it re-derives.
          </p>
          {commit.message ? <p className="note mono">{commit.message}</p> : null}
          {commit.error ? <p className="note tag-warn">{commit.error}</p> : null}
          {reveal.message ? <p className="note mono">{reveal.message}</p> : null}
          {reveal.error ? <p className="note tag-warn">{reveal.error}</p> : null}
        </>
      )}

      <h3>Exit</h3>
      {/* P-O13: rendered unconditionally, before any deposit — not only once a freeze is live. */}
      <p className="note dim" data-testid="exit-stale-oracle-disclosure">
        If the price feed goes stale, everything that reads NAV reverts, including your exit. There is no
        fallback price source, and the freeze lasts for as long as the feed stays stale.
      </p>
      <div className="act-row">
        <input
          type="text"
          inputMode="decimal"
          placeholder="Shares"
          value={exitInput}
          disabled={disabled || exit.busy}
          onChange={(e) => setExitInput(e.target.value)}
        />
        {shares != null ? (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={disabled}
            // shares is a raw WAD bigint (1 share = 10^18), not a human amount. `String(shares)`
            // would put the scaled integer straight into a box parseUnits(_, 18) then scales
            // AGAIN — one share becomes 1e36 and the call reverts. formatUnits(shares, 18, ...)
            // renders it as the exact decimal parseUnits(exitInput, 18) round-trips back to the
            // same bigint (both are plain decimal-string arithmetic, no float involved).
            onClick={() => setExitInput(formatUnits(shares, 18, { minFrac: 0, maxFrac: 18, group: false }))}
          >
            Use full balance
          </button>
        ) : null}
        <button
          type="button"
          className="btn"
          disabled={disabled || exit.busy || !canSign(creatorGate) || vaultActions === null || !vaultActions.exit.available}
          onClick={() => void handleExit()}
        >
          {exit.busy ? 'Exiting…' : 'Request exit'}
        </button>
      </div>
      {vaultActions && !vaultActions.exit.available ? (
        // Stated reason, not just a greyed button — vault-state.mjs's own wording, unchanged, so
        // this app never says something different from apps/web about the same refusal. Covers
        // the frozen-Mode-F trap (irrevocable queue during a freeze), an outright frozen vault,
        // "already queued", and "no shares" — none of which this button refused before.
        <p className={vaultActions.exit.severity === 'info' ? 'note dim' : 'note tag-warn'}>{vaultActions.exit.reason}</p>
      ) : queuedExitUnread ? (
        // A FAILED queuedExitShares read, not an absence of one — `?? 0n` on this field would
        // silently read a real already-queued exit as "clear to queue another", the same
        // vanishing-disclosure shape this repo keeps finding. Stated as unknown, not as clean.
        <p className="note tag-warn">Whether you already have a queued exit could not be read from chain — do not sign against this until it resolves.</p>
      ) : null}
      {/* Above the fold, never collapsible. An IMMEDIATE exit is a genuine quote; a queued exit
          (Mode F) takes the deposit's forecast wording and re-renders once `preview` reflects
          what actually settled — see this file's own note on `sizeImpactNotice` above. Withheld
          entirely while `pendingExecution` itself is still unread, so the wording is never
          guessed at ("quote" vs "forecast") from an unresolved mode. */}
      {pendingExecution === true
        ? sizeImpactNotice(exitForecast, 'exit-forecast')
        : pendingExecution === false
          ? sizeImpactNotice(exitForecast, 'exit-quote')
          : null}
      {pendingExecution === true ? (
        <p className="note tag-warn">
          A proposal is past its commit deadline: this exit QUEUES — irrevocably, no cancel — and settles later at
          whatever NAV holds once that proposal resolves.
        </p>
      ) : pendingExecution === false ? (
        <p className="note dim">No pending execution — this exit settles now, in this transaction, at current NAV.</p>
      ) : (
        <p className="note dim">Whether this exit settles now or queues has not been read yet.</p>
      )}
      {creatorGate.kind === 'refused' ? (
        <p className="note tag-warn">{creatorGate.reason}</p>
      ) : creatorGate.kind === 'unknown' ? (
        <p className="note dim">{creatorGate.reason}</p>
      ) : null}
      {exitFee == null ? (
        <p className="note dim">Exit fee ceiling has not been read yet.</p>
      ) : exitFee.kind === 'unknown' ? (
        // Explicit, not omitted: an unshown ceiling reads as "no fee applies", which is worse
        // than an unread one. Never fall back to a default number here.
        <p className="note tag-warn">{exitFee.reason}</p>
      ) : (
        <p className="note dim">{exitFee.reason}</p>
      )}

      {vault.frozen ? (
        // Explicit, not a side effect of an unpriced leg: see `preview`'s own comment above for
        // why "the total already suppresses itself" is not the same claim as "this is frozen".
        <p className="note tag-warn">
          No preview while frozen — settlement prices this exit through the oracle, and the oracle is stale.
        </p>
      ) : preview == null ? (
        <p className="note dim">What you would receive has not been read yet.</p>
      ) : !preview.ok ? (
        <p className="note dim">{preview.error}</p>
      ) : (
        <table className="grid">
          <tbody>
            <tr>
              <th scope="row">
                USDC
                <br />
                <span className={preview.perfFee === null ? 'tag-warn' : 'dim'}>
                  idle stables
                  {preview.perfFee !== null && preview.perfFee.maxUsdc > 0n
                    ? ', before the performance fee below'
                    : preview.perfFee === null
                      ? // Matches apps/web/index.html's identical branch: the fee could not be
                        // BOUNDED (costBasisUsdc unread, an unpriced leg, or a child unwind), never
                        // that no fee applies. Not rendering this here is the exact defect PR #350's
                        // review found -- a member-facing Total that reads as final when it is not.
                        '. The 10% performance fee is withheld from this leg and from every slice ' +
                        'below, and could not be bounded from the data here, so these are pre-fee ' +
                        'figures, not receipts'
                      : ''}
                </span>
              </th>
              <td className="num">{previewLeg(preview.usdcPayMin, preview.usdcPay, (n) => usdcShort(n))}</td>
            </tr>
            {preview.slices.map((s) => (
              <tr key={s.symbol}>
                <th scope="row">
                  {s.symbol}
                  <br />
                  <span className="dim">paid in the token itself</span>
                </th>
                <td className="num">
                  {previewLeg(s.amountMin, s.amount, (n) => formatUnits(n, s.decimals, { maxFrac: 8 }))} {s.symbol}
                  {s.valueWad !== null ? <><br /><span className="dim">{usdcShort(s.valueWad / USDC_SCALAR)} before the fee</span></> : null}
                </td>
              </tr>
            ))}
            <tr>
              <th scope="row">
                Exit fee {bpsPct(preview.feeBps)}
                {preview.isSoleHolder ? ', waived' : ''}
                <br />
                <span className="dim">
                  {preview.isSoleHolder
                    ? 'sole member: accrues to those who remain, and there are none'
                    : 'stays in the vault, adding to every remaining share'}
                </span>
              </th>
              <td className="num">{preview.feeValueWad !== null ? `−${usdcShort(preview.feeValueWad / USDC_SCALAR)}` : bpsPct(preview.feeBps)}</td>
            </tr>
            {preview.perfFee !== null && preview.perfFee.maxUsdc > 0n ? (
              <tr>
                <th scope="row">
                  Performance fee, up to 10% of gain
                  <br />
                  <span className="dim">withheld uniformly from every leg above; the exact figure depends on your loss carry, which is not exposed here</span>
                </th>
                <td className="num">−{usdcShort(0n)} to −{usdcShort(preview.perfFee.maxUsdc)}</td>
              </tr>
            ) : null}
            <tr>
              <th scope="row">Total value{preview.valueComplete ? '' : ': cannot be totalled'}</th>
              <td className="num">
                {preview.payoutValueWad !== null
                  ? previewLeg(
                      preview.payoutValueMinWad === null ? null : preview.payoutValueMinWad / USDC_SCALAR,
                      preview.payoutValueWad / USDC_SCALAR,
                      (n) => usdcShort(n),
                    )
                  : '—'}
              </td>
            </tr>
          </tbody>
        </table>
      )}
      {preview?.ok && preview.coversFromChildren ? (
        <p className="note tag-warn">
          Part of this exit unwinds child-vault positions — this preview covers the common path only and understates
          what you would actually receive.
        </p>
      ) : null}
      {preview?.ok &&
      preview.perfFee === null &&
      preview.valueComplete &&
      !preview.coversFromChildren &&
      preview.payoutValueWad !== null &&
      preview.payoutValueWad > 0n ? (
        // The one case previewExit CAN price a gain but cannot bound the performance fee taken from
        // it — costBasisUsdc failed to read independently of everything else above. Every other
        // null-perfFee cause already has its own warning (coversFromChildren) or its own label
        // (valueComplete driving "cannot be totalled"), so reaching here means specifically this.
        <p className="note tag-warn">
          The Total above is pre-fee, not a receipt — the 10% performance fee could not be bounded from
          what was read, so it is not shown as a range here the way it is on the leg rows.
        </p>
      ) : null}

      {exit.message ? <p className="note mono">{exit.message}</p> : null}
      {exit.error ? <p className="note tag-warn">{exit.error}</p> : null}

      {address ? (
        <p className="note dim">
          Acting as {shortAddress(address)}
          {isSeeded(address, SEEDED_ADDRESSES) ? ' — seeded wallet, RWAlly operator funds' : ''}.
        </p>
      ) : null}
    </section>
  );
}
