/**
 * AL-11 / pendings-v1 §14 — what "an operable Sponsor" means, in numbers.
 *
 * Every real transaction of the product is paid by the organization's Sponsor, and a Plutus
 * transaction needs **two** separate things from it:
 *
 *   - a **collateral** UTxO of at least 5 tADA (`SPONSOR_COLLATERAL_LOVELACE`), which is not an
 *     input of the transaction, and
 *   - at least one **other** UTxO to pay the fee and receive the change.
 *
 * A top-up that leaves the Sponsor with a single UTxO is therefore unusable, however large it is:
 * that is exactly the pending point 14 ("with less than 8 tADA the Sponsor receives a single UTxO
 * and it is not enough for fee + collateral"). The split happens at 8 tADA = 5 collateral + 3 fee,
 * so:
 *
 *   - minimum **Sponsor** balance to operate: 8 tADA (two UTxOs: 5 + 3).
 *   - minimum **top-up** with the default 10 % Sponsor share (`topup_sponsor_share_bps = 1000`):
 *     8 / 0,10 = **80 tADA** (72 tADA to the Treasury, 8 tADA to the Sponsor).
 *
 * Pure functions, lovelace as BigInt, no I/O: the engine and the CLI can both use them.
 */

export const SPONSOR_COLLATERAL_LOVELACE = 5_000_000n;
export const SPONSOR_MIN_FEE_UTXO_LOVELACE = 3_000_000n;
/** 5 tADA collateral + 3 tADA for fee/change = the split threshold used by the top-up flow. */
export const SPONSOR_MIN_OPERABLE_LOVELACE =
  SPONSOR_COLLATERAL_LOVELACE + SPONSOR_MIN_FEE_UTXO_LOVELACE;

export interface SponsorLiquidityThresholds {
  collateralLovelace?: bigint;
  minFeeUtxoLovelace?: bigint;
}

export type SponsorLiquidityReason =
  | 'OPERABLE'
  | 'NO_UTXOS'
  | 'SINGLE_UTXO'
  | 'NO_COLLATERAL_UTXO'
  | 'NO_FEE_UTXO';

export interface SponsorLiquidityAssessment {
  totalLovelace: bigint;
  utxoCount: number;
  /** UTxOs big enough to act as collateral. */
  collateralCandidates: number;
  /** UTxOs big enough to pay a fee once one of them is set aside as collateral. */
  feeCandidates: number;
  operable: boolean;
  reason: SponsorLiquidityReason;
  /** Lovelace still missing to reach the operable minimum (0 when operable by balance). */
  shortfallLovelace: bigint;
  message: string;
}

/**
 * Minimum **Sponsor balance** required to build one transaction.
 * Independent of how the balance got there.
 */
export function minOperableSponsorLovelace(
  thresholds: SponsorLiquidityThresholds = {},
): bigint {
  const collateral = thresholds.collateralLovelace ?? SPONSOR_COLLATERAL_LOVELACE;
  const fee = thresholds.minFeeUtxoLovelace ?? SPONSOR_MIN_FEE_UTXO_LOVELACE;
  return collateral + fee;
}

/**
 * Minimum **top-up** that leaves the Sponsor operable, given the configured Sponsor share.
 * `sponsorShareBps = 1000` (10 %) and the default 8 tADA minimum give 80 tADA.
 */
export function minTopUpForOperableSponsor(
  sponsorShareBps: number,
  minSponsorLovelace: bigint = SPONSOR_MIN_OPERABLE_LOVELACE,
): bigint {
  if (!Number.isFinite(sponsorShareBps) || sponsorShareBps <= 0) {
    throw new Error(`sponsorShareBps must be a positive number, got ${sponsorShareBps}`);
  }
  const bps = BigInt(Math.round(sponsorShareBps));
  // ceil(min * 10000 / bps)
  return (minSponsorLovelace * 10_000n + bps - 1n) / bps;
}

/**
 * Classify the Sponsor UTxO set: can a Plutus transaction be built from it right now?
 * Accepts plain lovelace strings/bigints so it works with any provider shape.
 */
export function assessSponsorLiquidity(
  utxoLovelace: ReadonlyArray<string | bigint>,
  thresholds: SponsorLiquidityThresholds = {},
): SponsorLiquidityAssessment {
  const collateral = thresholds.collateralLovelace ?? SPONSOR_COLLATERAL_LOVELACE;
  const minFee = thresholds.minFeeUtxoLovelace ?? SPONSOR_MIN_FEE_UTXO_LOVELACE;
  const minimum = collateral + minFee;

  const amounts = utxoLovelace
    .map((v) => (typeof v === 'bigint' ? v : BigInt(v)))
    .sort((a, b) => (a === b ? 0 : a > b ? -1 : 1));
  const total = amounts.reduce((acc, v) => acc + v, 0n);
  const shortfall = total >= minimum ? 0n : minimum - total;

  const collateralCandidates = amounts.filter((v) => v >= collateral).length;
  const feeCandidates = amounts.filter((v) => v >= minFee).length;

  const base = {
    totalLovelace: total,
    utxoCount: amounts.length,
    collateralCandidates,
    feeCandidates,
    shortfallLovelace: shortfall,
  };

  const describe = (reason: SponsorLiquidityReason, message: string) => ({
    ...base,
    operable: reason === 'OPERABLE',
    reason,
    message,
  });

  if (amounts.length === 0) {
    return describe(
      'NO_UTXOS',
      `Sponsor has no UTxOs. It needs at least ${lovelaceToAda(collateral)} tADA of collateral ` +
        `plus a second UTxO of ${lovelaceToAda(minFee)} tADA for the fee (minimum ` +
        `${lovelaceToAda(minimum)} tADA in two UTxOs).`,
    );
  }
  if (amounts.length === 1) {
    return describe(
      'SINGLE_UTXO',
      `Sponsor has a single UTxO of ${lovelaceToAda(amounts[0]!)} tADA: the collateral cannot ` +
        `also pay the fee. It needs two UTxOs (${lovelaceToAda(collateral)} + ` +
        `${lovelaceToAda(minFee)} tADA minimum).`,
    );
  }
  if (collateralCandidates === 0) {
    return describe(
      'NO_COLLATERAL_UTXO',
      `Sponsor has ${amounts.length} UTxOs but none reaches the ${lovelaceToAda(collateral)} tADA ` +
        `required for collateral.`,
    );
  }
  // One collateral UTxO is set aside; another UTxO must still cover the fee.
  const remainingFeeCandidates = amounts
    .slice(1)
    .filter((v) => v >= minFee).length;
  if (remainingFeeCandidates === 0) {
    return describe(
      'NO_FEE_UTXO',
      `Sponsor has a collateral UTxO but no second UTxO of at least ${lovelaceToAda(minFee)} tADA ` +
        `to pay the fee.`,
    );
  }
  return describe(
    'OPERABLE',
    `Sponsor is operable: ${amounts.length} UTxOs, ${lovelaceToAda(total)} tADA total, ` +
      `collateral and fee available.`,
  );
}

function lovelaceToAda(value: bigint): string {
  const whole = value / 1_000_000n;
  const frac = value % 1_000_000n;
  if (frac === 0n) return whole.toString();
  return `${whole}.${frac.toString().padStart(6, '0').replace(/0+$/, '')}`;
}
