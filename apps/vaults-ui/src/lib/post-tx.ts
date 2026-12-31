/**
 * What happens to reads after a transaction. Plain functions with no runtime imports, so
 * `test/ui-hardening.test.mjs` runs them directly under `node --test`.
 */

export interface Settled {
  /** Counts settled transactions; 0 until the first one. */
  readonly n: number;
  /** The newest receipt block seen. `null` when no receipt was ever in hand. */
  readonly block: bigint | null;
}

export function createTxSignal() {
  let current: Settled = { n: 0, block: null };
  const listeners = new Set<() => void>();
  return {
    current: (): Settled => current,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(block: bigint | null): void {
      const newer = block !== null && (current.block === null || block > current.block);
      current = { n: current.n + 1, block: newer ? block : current.block };
      for (const listener of listeners) listener();
    },
  };
}

export const txSignal = createTxSignal();

/**
 * Waits for a transaction with `wait`, then calls `reread` with the receipt's block, whatever the
 * outcome was. `reread` gets `null` when the wait produced no receipt.
 */
export async function afterTx<A, R extends { readonly blockNumber?: bigint }, T>(
  client: { waitForTransactionReceipt(args: A): Promise<R> },
  wait: (watched: { waitForTransactionReceipt(args: A): Promise<R> }) => Promise<T>,
  reread: (block: bigint | null) => void,
): Promise<T> {
  let block: bigint | null = null;
  const result = await wait({
    async waitForTransactionReceipt(args: A) {
      const receipt = await client.waitForTransactionReceipt(args);
      block = receipt.blockNumber ?? null;
      return receipt;
    },
  });
  reread(block);
  return result;
}

interface Retry {
  readonly attempts: number;
  readonly sleep: (ms: number) => Promise<void>;
}
const RETRY: Retry = { attempts: 5, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** `run` again, a bounded number of times, while it throws or `again` says the answer is no good. */
async function retrying<T>(run: () => Promise<T>, { attempts, sleep }: Retry, again: (v: T) => boolean = () => false): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      const value = await run();
      if (i >= attempts || !again(value)) return value;
    } catch (e) {
      if (i >= attempts) throw e;
    }
    await sleep(500 * i);
  }
}

/**
 * A client whose reads are not older than `minBlock`: waits for the node to report a head at or
 * past it, then pins every read to that head, so a lagging node behind a load balancer errors and
 * is asked again instead of answering with old state. Throws if the node never gets there.
 * With no `minBlock` the client is returned as it is.
 */
export async function readClient<C extends object>(client: C, minBlock: bigint | null, retry: Retry = RETRY): Promise<C> {
  if (minBlock === null) return client;
  const raw = client as unknown as {
    getBlockNumber(args: { cacheTime: number }): Promise<bigint>;
    readContract(args: object): Promise<unknown>;
    multicall(args: object): Promise<readonly { readonly status?: string }[]>;
  };
  const blockNumber = await retrying(async () => {
    const head = await raw.getBlockNumber({ cacheTime: 0 });
    if (head < minBlock) throw new Error(`The RPC node is at block ${head}, behind block ${minBlock}.`);
    return head;
  }, retry);
  return {
    ...client,
    getBlockNumber: async () => blockNumber,
    readContract: (args: object) => retrying(() => raw.readContract({ ...args, blockNumber }), retry),
    // With `allowFailure`, viem reports an unserved block as every call failing, not as a throw.
    multicall: (args: object) =>
      retrying(
        () => raw.multicall({ ...args, blockNumber }),
        retry,
        (results) => results.length > 0 && results.every((r) => r.status === 'failure'),
      ),
  };
}

interface VaultRead {
  readonly address: string;
  readonly manifestVerified: string;
}

/**
 * The page state after a read. A failed read never replaces a good one. A manifest check that
 * could not be read does not withdraw a `verified` this session already read for that address;
 * `not-found` is an answer and does replace it.
 */
export function afterRead<S extends { readonly kind: string }>(prev: S, next: S): S {
  if (prev.kind !== 'ready') return next;
  if (next.kind !== 'ready') return prev;
  const before = (prev as unknown as { data: readonly VaultRead[] }).data;
  const after = (next as unknown as { data: readonly VaultRead[] }).data;
  const data = after.map((v) =>
    v.manifestVerified === 'unknown' && before.some((p) => p.address === v.address && p.manifestVerified === 'verified')
      ? { ...v, manifestVerified: 'verified' }
      : v,
  );
  return { ...next, data };
}

/** The vault's address pair, keeping the earlier object when nothing in it changed. */
export function samePair<P extends { readonly usdc: string; readonly governance: string }>(prev: P | null, next: P): P {
  return prev && prev.usdc === next.usdc && prev.governance === next.governance ? prev : next;
}

interface Escrow<E> {
  /** Member and vault the list was read for. */
  readonly key: string;
  readonly list: readonly E[];
}

/** A reread of one member's escrow: an asset that could not be read keeps its last good entry. */
export function mergeClaimable<E extends { readonly asset: string }>(
  prev: Escrow<E> | null,
  key: string,
  claimable: readonly E[],
  unread: readonly { readonly asset: string }[],
): Escrow<E> {
  const kept = prev?.key === key ? prev.list.filter((c) => unread.some((u) => u.asset === c.asset)) : [];
  return { key, list: [...claimable, ...kept] };
}
