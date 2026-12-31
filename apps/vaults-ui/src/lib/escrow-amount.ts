/**
 * Decimals of an escrowed asset. `claimable` is in the token's own base units: 6 for the vault's
 * USDC, and `assetUnit` (10 ** decimals, read from the vault) for a basket leg. `null` when the
 * asset is neither, so the caller shows the raw figure rather than a guessed scale.
 */
export function escrowDecimals(
  asset: string,
  usdc: string | null | undefined,
  basket: readonly { readonly address: string; readonly assetUnit: bigint }[],
): number | null {
  const a = asset.toLowerCase();
  if (usdc && a === usdc.toLowerCase()) return 6;
  const leg = basket.find((l) => l.address.toLowerCase() === a);
  return leg ? leg.assetUnit.toString().length - 1 : null;
}

/** An escrowed balance as both views print it: in the asset's decimals, or raw when unknown. */
export function escrowAmount(
  amount: bigint,
  asset: string,
  usdc: string | null | undefined,
  basket: readonly { readonly address: string; readonly assetUnit: bigint }[],
  format: (value: bigint, decimals: number) => string,
): string {
  const decimals = escrowDecimals(asset, usdc, basket);
  return decimals === null ? amount.toString() : format(amount, decimals);
}
