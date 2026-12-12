/**
 * T09 — sponsor input selection: a single large UTxO, a collateral plus token-only UTxOs,
 *       balance fragmentation and a fee above the estimate (AL-14).
 * T15 — validity window and min-UTxO (AL-15): the upper bound is the tightest expiry of
 *       all missions involved and is rejected when already past; min-UTxO is computed per
 *       output kind instead of a single fixed threshold.
 * AL-19 — network-aware address validation and CIP-20 byte limits.
 */

import { describe, expect, it } from 'vitest';
import {
  assertBuiltTxWithinCaps,
  computeValidityWindow,
  effectiveOperationalCaps,
  MIN_UTXO_ADA_ONLY_FALLBACK_LOVELACE,
  MIN_UTXO_ADA_ONLY_LOVELACE,
  MIN_UTXO_MISSION_OUTPUT_LOVELACE,
  minUtxoLovelaceForOutput,
  preprodMsToSlot,
  requiredCollateralLovelace,
  selectAdaUtxos,
  selectSponsorInputs,
  validateAddressForNetwork,
  type ChainUtxo,
} from '../../src/chain/index.js';
import { enforceUtf8ByteLimit, CIP20_MAX_LINE_BYTES } from '../../src/chain/cip20.js';

const SPONSOR = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000020';
const SCRIPT_ADDRESS = 'addr_test1wqxu6arwn46zy6usrqm3t4kmdjd4ld0x3m6cg85qhv2adcge4xw3t';
const POLICY_ID = '0dcd746e9d74226b90183715d6db6c9b5fb5e68ef5841e80bb15d6e1';
const MISSION_ID = 'aa'.repeat(32);

let seq = 0;
function utxo(lovelace: string, assets: Record<string, string> = {}): ChainUtxo {
  seq += 1;
  return {
    ref: { txHash: String(seq).padStart(64, '0'), outputIndex: 0 },
    address: SPONSOR,
    lovelace,
    assets,
  };
}

const CAPS = effectiveOperationalCaps('preprod');
const MAX_COLLATERAL = BigInt(CAPS.maxCollateralLovelace);
const refKey = (u: ChainUtxo) => `${u.ref.txHash}#${u.ref.outputIndex}`;

describe('T09 — sponsor funding and collateral are strict and disjoint (AL-14)', () => {
  it('sizes collateral from the protocol percentage, not a fixed guarantee', () => {
    // ceil(1_200_000 * 150 / 100)
    expect(requiredCollateralLovelace(1_200_000n, 150)).toBe(1_800_000n);
    expect(requiredCollateralLovelace(1n, 150)).toBe(2n);
    expect(requiredCollateralLovelace(1_000_000n, 200)).toBe(2_000_000n);
  });

  it('a single large UTxO cannot serve as both collateral and fee funding', () => {
    const res = selectSponsorInputs({
      utxos: [utxo('100000000')],
      minFundingLovelace: 3_500_000n,
      maxCollateralLovelace: MAX_COLLATERAL,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('SPONSOR_INSUFFICIENT_UTXOS');
      expect(res.error.message).toContain('for fees on top of the');
    }
  });

  it('never reuses the collateral as funding and never selects token-bearing UTxOs', () => {
    const collateralCandidate = utxo('5000000');
    const tokenOnly = utxo('20000000', { [`${POLICY_ID}${MISSION_ID}`]: '1' });
    const res = selectSponsorInputs({
      utxos: [collateralCandidate, tokenOnly],
      minFundingLovelace: 3_500_000n,
      maxCollateralLovelace: MAX_COLLATERAL,
    });
    // Only one ADA-only UTxO exists: it can be collateral or funding, never both.
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('SPONSOR_INSUFFICIENT_UTXOS');
    }
  });

  it('fails clearly when every UTxO carries tokens, instead of falling back to one', () => {
    const res = selectSponsorInputs({
      utxos: [
        utxo('20000000', { [`${POLICY_ID}aa`]: '1' }),
        utxo('30000000', { [`${POLICY_ID}bb`]: '1' }),
      ],
      minFundingLovelace: 3_500_000n,
      maxCollateralLovelace: MAX_COLLATERAL,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).toContain('no ADA-only UTxO');
      expect(res.error.message).toContain('2 token-bearing UTxO(s)');
    }
  });

  it('selects disjoint inputs when liquidity is sufficient', () => {
    const small = utxo('2000000');
    const big = utxo('50000000');
    const res = selectSponsorInputs({
      utxos: [small, big],
      minFundingLovelace: 3_500_000n,
      maxCollateralLovelace: MAX_COLLATERAL,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Smallest UTxO covering the collateral is preferred, large ones stay for fees.
    expect(refKey(res.data.collateral)).toBe(refKey(small));
    expect(res.data.funding.map(refKey)).toEqual([refKey(big)]);
    expect(res.data.funding.map(refKey)).not.toContain(refKey(res.data.collateral));
    expect(res.data.requiredCollateral).toBe(1_800_000n);
  });

  it('aggregates fragmented balance across several disjoint funding inputs', () => {
    const utxos = [
      utxo('1900000'), // collateral candidate
      utxo('1000000'),
      utxo('1000000'),
      utxo('1000000'),
      utxo('1000000'),
    ];
    const res = selectSponsorInputs({
      utxos,
      minFundingLovelace: 3_500_000n,
      maxCollateralLovelace: MAX_COLLATERAL,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(refKey(res.data.collateral)).toBe(refKey(utxos[0]!));
    expect(res.data.funding.length).toBe(4);
    expect(res.data.totalFunding).toBe(4_000_000n);
    const keys = new Set([refKey(res.data.collateral), ...res.data.funding.map(refKey)]);
    expect(keys.size).toBe(5);
  });

  it('rejects when the fee estimate demands more collateral than the cap allows', () => {
    const res = selectSponsorInputs({
      utxos: [utxo('100000000'), utxo('100000000')],
      minFundingLovelace: 3_500_000n,
      // A 4 tADA fee needs 6 tADA of collateral, above the 5 tADA cap.
      estimatedFeeLovelace: 4_000_000n,
      maxCollateralLovelace: MAX_COLLATERAL,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).toContain('above the 5000000 lovelace cap');
    }
  });

  it('a fee above the estimate is caught by the post-build guard, before signing', () => {
    // Collateral sized for a 1.2 tADA fee, but the builder produced a 3 tADA fee.
    const guard = assertBuiltTxWithinCaps(
      { feeLovelace: '3000000', collateralLovelace: '1800000' },
      CAPS,
    );
    expect(guard.ok).toBe(false);
    if (!guard.ok) {
      expect(guard.error.message).toContain('does not cover 150%');
    }

    // A fee above the operational cap is refused outright.
    const overCap = assertBuiltTxWithinCaps(
      { feeLovelace: '5000001', collateralLovelace: '5000000' },
      CAPS,
    );
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) {
      expect(overCap.error.message).toContain('maxFeeLovelace 5000001 exceeds cap 5000000');
    }

    // Consistent fee + collateral at the cap passes.
    expect(
      assertBuiltTxWithinCaps(
        { feeLovelace: '1200000', collateralLovelace: '1800000' },
        CAPS,
      ).ok,
    ).toBe(true);
  });

  it('owner coin selection stays ADA-only in every branch', () => {
    const tokenHeavy: ChainUtxo[] = [utxo('100000000', { [`${POLICY_ID}cc`]: '1' })];
    expect(selectAdaUtxos(tokenHeavy, 10_000_000n)).toBeNull();

    const mixed = [utxo('100000000', { [`${POLICY_ID}cc`]: '1' }), utxo('60000000')];
    const sel = selectAdaUtxos(mixed, 10_000_000n);
    expect(sel).not.toBeNull();
    expect(sel?.selected.every((u) => Object.keys(u.assets).length === 0)).toBe(true);
  });
});

describe('T15 — validity window uses the tightest expiry (AL-15)', () => {
  const NOW_MS = 1_700_000_000_000;
  const currentSlot = preprodMsToSlot(NOW_MS);

  const parentExpiry = NOW_MS + 60 * 60 * 1000; // one hour
  const nearChildExpiry = NOW_MS + 5 * 60 * 1000; // five minutes
  const expiredChild = NOW_MS - 60 * 1000; // already past

  it('a parent-only window would overshoot a short-lived child', () => {
    const parentOnly = computeValidityWindow(currentSlot, parentExpiry);
    expect(parentOnly.ok).toBe(true);
    if (!parentOnly.ok) return;

    const childSlot = preprodMsToSlot(nearChildExpiry);
    // This is the defect: the parent window ends after the child's expiry.
    expect(parentOnly.data.invalidHereafter).toBeGreaterThan(childSlot);
  });

  it('takes the minimum across parent and every child, in both orders', () => {
    const childSlot = preprodMsToSlot(nearChildExpiry);

    const childLast = computeValidityWindow(currentSlot, [parentExpiry, nearChildExpiry]);
    const childFirst = computeValidityWindow(currentSlot, [nearChildExpiry, parentExpiry]);
    expect(childLast.ok && childFirst.ok).toBe(true);
    if (!childLast.ok || !childFirst.ok) return;

    expect(childLast.data.invalidHereafter).toBe(childFirst.data.invalidHereafter);
    expect(childLast.data.invalidHereafter).toBeLessThanOrEqual(childSlot);
  });

  it('rejects an expiry already past the current slot, in both orders', () => {
    const a = computeValidityWindow(currentSlot, [parentExpiry, expiredChild]);
    const b = computeValidityWindow(currentSlot, [expiredChild, parentExpiry]);
    for (const res of [a, b]) {
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('MISSION_EXPIRED');
        expect(res.error.message).toContain('is not after the current slot');
      }
    }
  });

  it('caps the window at the network default when every expiry is far away', () => {
    const far = computeValidityWindow(currentSlot, [NOW_MS + 86_400_000]);
    expect(far.ok).toBe(true);
    if (!far.ok) return;
    expect(far.data.invalidHereafter).toBe(currentSlot + 900);
    expect(far.data.invalidBefore).toBe(currentSlot - 60);
  });

  it('rejects a malformed or empty expiry list', () => {
    expect(computeValidityWindow(currentSlot, []).ok).toBe(false);
    expect(computeValidityWindow(currentSlot, [0]).ok).toBe(false);
    expect(computeValidityWindow(currentSlot, [Number.NaN]).ok).toBe(false);
  });
});

describe('T15 — min-UTxO is computed per output kind (AL-15)', () => {
  it('a mission output needs more than a plain ADA output', () => {
    const missionMin = minUtxoLovelaceForOutput(
      {
        address: SCRIPT_ADDRESS,
        lovelace: '15000000',
        assets: { [`${POLICY_ID}${MISSION_ID}`]: '1' },
        inlineDatumCbor: 'd87980',
      },
      MIN_UTXO_MISSION_OUTPUT_LOVELACE,
    );
    expect(missionMin).toBe(1_189_560n);
    expect(missionMin).toBeGreaterThan(MIN_UTXO_ADA_ONLY_FALLBACK_LOVELACE);
    expect(missionMin).toBeLessThan(MIN_UTXO_MISSION_OUTPUT_LOVELACE);
  });

  it('the 1 tADA preprod example payment is above the ADA-only min-UTxO', () => {
    // The simulated builder used to reject it against the 1.5 tADA mission floor.
    expect(MIN_UTXO_ADA_ONLY_LOVELACE).toBe(849_070n);
    expect(1_000_000n).toBeGreaterThan(MIN_UTXO_ADA_ONLY_LOVELACE);
    expect(1_000_000n).toBeLessThan(MIN_UTXO_MISSION_OUTPUT_LOVELACE);
  });

  it('falls back to the named floor when the address cannot be serialized', () => {
    // A deterministic simulator placeholder is not valid Bech32 on purpose.
    expect(
      minUtxoLovelaceForOutput(
        { address: SPONSOR, lovelace: '1000000' },
        MIN_UTXO_ADA_ONLY_FALLBACK_LOVELACE,
      ),
    ).toBe(MIN_UTXO_ADA_ONLY_FALLBACK_LOVELACE);
  });
});

describe('AL-19 — address and CIP-20 validation', () => {
  it('accepts a testnet address and rejects a mainnet one', () => {
    expect(validateAddressForNetwork(SCRIPT_ADDRESS, 0).ok).toBe(true);

    const mainnet = validateAddressForNetwork(
      'addr1w8phkx6acpnf78fuvxn0mkew3l0fd058hzquvz7w36x4gtcyjy7wx',
      0,
    );
    expect(mainnet.ok).toBe(false);
    if (!mainnet.ok) {
      expect(mainnet.error.code).toBe('MAINNET_BLOCKED');
    }
  });

  it('rejects a bad checksum, an empty value and a non-address bech32 string', () => {
    for (const bad of ['', '  ', 'stake_test1uqevw2xnsc0pvn9t9r9c7qryfqfeerchgrlm3ea2nefr9hqp8n5xl']) {
      expect(validateAddressForNetwork(bad, 0).ok).toBe(false);
    }
    // Regex-valid shape, invalid checksum: only SDK decoding catches this.
    const badChecksum = validateAddressForNetwork(SPONSOR, 0);
    expect(badChecksum.ok).toBe(false);
    if (!badChecksum.ok) {
      expect(badChecksum.error.message).toContain('Bech32/CBOR decoding');
    }
  });

  it('truncates CIP-20 lines by UTF-8 bytes, not characters', () => {
    // 40 multibyte characters: 120 UTF-8 bytes but only 40 characters, so a
    // character-based slice(0, 64) would leave 64 chars = 192 bytes.
    const multibyte = 'ñ'.repeat(40) + '€'.repeat(20);
    expect(multibyte.slice(0, 64).length).toBe(60);
    expect(Buffer.byteLength(multibyte.slice(0, 64), 'utf8')).toBeGreaterThan(
      CIP20_MAX_LINE_BYTES,
    );

    const bounded = enforceUtf8ByteLimit(multibyte, CIP20_MAX_LINE_BYTES);
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(CIP20_MAX_LINE_BYTES);
    // No broken codepoint at the boundary.
    expect(Buffer.from(bounded, 'utf8').toString('utf8')).toBe(bounded);

    const emoji = '🙂'.repeat(30);
    const boundedEmoji = enforceUtf8ByteLimit(emoji, CIP20_MAX_LINE_BYTES);
    expect(Buffer.byteLength(boundedEmoji, 'utf8')).toBe(64);
    expect([...boundedEmoji].length).toBe(16);
  });
});
