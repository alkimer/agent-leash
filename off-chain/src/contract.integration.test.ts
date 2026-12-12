import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { GiftCardContract, hasBundledBlueprint } from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test: a full mint→lock→redeem round-trip against a
// real local devnet (Yaci DevKit). It is gated so it runs ONLY when a devnet is
// available and the on-chain blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f test/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package — only the unit-tested `contract.ts` does.
//
// ── Network profile (decision 4 of the 12/12 brief, finding AL-20) ──────────
// The gate is the EXPLICIT profile `CHAIN_MODE` ∈ { memory | yaci | preprod },
// NOT the mere presence of `INDEXER_URL`. Before this change any non-empty
// `INDEXER_URL` enabled the suite, so a `.env` pointing at Demeter/preprod ran
// what the test name calls a Yaci devnet round-trip — which is why the audit had
// to work around it with `INDEXER_URL= npm test`. An unknown profile fails
// closed; it never degrades to `memory` in silence.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const NETWORK_PROFILES = ["memory", "yaci", "preprod"] as const;
type NetworkProfile = (typeof NETWORK_PROFILES)[number];

/**
 * Resolve the explicit network profile. Absent/blank means the documented
 * default (`memory`); any other unrecognised value is a hard failure.
 */
function resolveNetworkProfile(
  raw: string | undefined,
): { ok: true; profile: NetworkProfile } | { ok: false; reason: string } {
  const value = (raw ?? "").trim();
  if (value === "") return { ok: true, profile: "memory" };
  if ((NETWORK_PROFILES as readonly string[]).includes(value)) {
    return { ok: true, profile: value as NetworkProfile };
  }
  return {
    ok: false,
    reason:
      `CHAIN_MODE='${value}' is not a known network profile. ` +
      `Valid values: ${NETWORK_PROFILES.join(" | ")}` +
      (value === "devnet" ? " (the legacy label 'devnet' is now 'yaci')." : "."),
  };
}

const profileResult = resolveNetworkProfile(process.env.CHAIN_MODE);
const profile = profileResult.ok ? profileResult.profile : null;
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();

// When set (by the end-to-end CI smoke test), a skip in the real phase is a
// failure. The top-level `just test` also runs this suite standalone with no
// devnet (profile `memory`) before the devnet phase; that skip is expected and
// must stay green. Strict mode fails only on the `yaci` profile, where the
// round-trip is mandatory.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (!profileResult.ok) {
  describe("GiftCard round-trip on a Yaci devnet", () => {
    it("fails closed on an unknown network profile", () => {
      throw new Error(profileResult.reason);
    });
  });
}

const blockers: string[] = [];
if (profile === "yaci") {
  if (indexerUrl === "") {
    blockers.push("INDEXER_URL is empty, so there is no Yaci devnet to talk to.");
  }
  if (!hasBundledBlueprint()) {
    blockers.push("no bundled blueprint — build the on-chain component first (`just build`).");
  }
}

// `yaci` is the only profile this round-trip runs on: `memory` has no node and
// `preprod` would spend tADA.
const canRun = profile === "yaci" && blockers.length === 0;

if (requireDevnet && profile === "yaci" && blockers.length > 0) {
  describe("GiftCard round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (profile=yaci)", () => {
      throw new Error(`Devnet required but the round-trip cannot run: ${blockers.join(" ")}`);
    });
  });
}
if (requireDevnet && profile === "preprod") {
  describe("GiftCard round-trip on a Yaci devnet", () => {
    it("refuses to spend tADA on preprod", () => {
      throw new Error(
        "CHAIN_MODE=preprod: this round-trip only runs on the yaci profile (it would spend tADA).",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on-chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}


type FaucetAttempt = {
  address: string;
  ada: string;
  attempt: number;
  httpStatus: number | null;
  /** The faucet's own body or exception text — never signing material. */
  response: string;
  indexedUtxos?: number;
};

const faucetLog: FaucetAttempt[] = [];

/**
 * Top up `address` with `ada` ADA from the devnet faucet, retrying on failure,
 * and return only once at least `expectUtxos` UTxOs are visible to the indexer.
 * Every attempt (and the faucet's answer) is recorded for diagnosis.
 */
async function topup(
  provider: YaciProvider,
  address: string,
  ada: string,
  expectUtxos: number,
  attempts = 4,
): Promise<void> {
  let lastFailure = "no attempt made";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const record: FaucetAttempt = {
      address,
      ada,
      attempt,
      httpStatus: null,
      response: "",
    };
    try {
      const res = await fetch(
        `${adminUrl.replace(/\/+$/, "")}/local-cluster/api/addresses/topup`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address, adaAmount: Number(ada) }),
          signal: AbortSignal.timeout(60_000),
        },
      );
      record.httpStatus = res.status;
      const text = await res.text();
      record.response = text.slice(0, 400);
      let acknowledged = res.ok;
      try {
        const parsed = JSON.parse(text) as { status?: unknown };
        if (typeof parsed.status === "boolean") acknowledged = res.ok && parsed.status;
      } catch {
        // Not JSON: the HTTP status is all we have.
      }
      if (!acknowledged) {
        lastFailure = `faucet top-up of ${ada} ADA to ${address} failed: HTTP ${res.status} ${record.response}`;
        faucetLog.push(record);
        await wait(3_000);
        continue;
      }
    } catch (err) {
      record.response = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      lastFailure = `faucet top-up of ${ada} ADA to ${address} threw: ${record.response}`;
      faucetLog.push(record);
      await wait(3_000);
      continue;
    }

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const utxos = await provider.fetchAddressUTxOs(address);
      if (utxos.length >= expectUtxos) {
        record.indexedUtxos = utxos.length;
        faucetLog.push(record);
        return;
      }
      await wait(1_500);
    }
    const seen = (await provider.fetchAddressUTxOs(address)).length;
    record.indexedUtxos = seen;
    faucetLog.push(record);
    lastFailure =
      `faucet accepted ${ada} ADA for ${address} (HTTP ${record.httpStatus}) but the indexer ` +
      `still reports ${seen} UTxO(s) after 90s (expected >= ${expectUtxos})`;
  }
  throw new Error(`${lastFailure}\nFaucet attempt log: ${JSON.stringify(faucetLog, null, 2)}`);
}

(canRun ? describe : describe.skip)("GiftCard round-trip on a Yaci devnet", () => {
  it("mints + locks a gift card, then redeems it", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // A fresh throwaway wallet — no seed phrase needed, the devnet faucet funds
    // it. (brew() returns the mnemonic words; tolerate string or string[].)
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();

    // Fund from the faucet: a small UTxO usable as collateral + a large one to
    // spend. NOTE: Yaci's topup amount is in ADA, not lovelace.
    //
    // AL-20 point 4: two audit runs saw these two top-ups fail intermittently
    // with the cause never isolated. `topup()` now records every attempt with its
    // HTTP status and body, treats a `{"status": false}` body as a failure (the
    // faucet answers HTTP 200 on some of them), retries, and only returns once
    // the funds are INDEXED — building against un-indexed funds is exactly how a
    // flaky run fails. No signing material is ever logged.
    await topup(provider, address, "10", 1); // 10 ADA (collateral)
    await topup(provider, address, "10000", 2); // 10,000 ADA (funds)

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );
    const contract = new GiftCardContract({ provider, network, wallet });

    // Create: mint a unique token and lock 5 ADA at the redeem script address.
    const create = await contract.createGiftCard("IntegrationGift", {
      lovelace: 5_000_000n,
    });
    await create.sign();
    await create.submit();
    await confirmed(provider, create.txHash);

    const giftUtxo = await contract.getGiftCardUtxo(create.txHash);
    expect(giftUtxo, "the create tx should produce a gift-card UTxO").toBeDefined();

    // Redeem: burn the token and release the locked assets back to the wallet.
    const redeem = await contract.redeemGiftCard(giftUtxo!);
    await redeem.sign();
    await redeem.submit();
    await confirmed(provider, redeem.txHash);
    expect(redeem.txHash).toMatch(/^[0-9a-f]{64}$/);
  }, 180_000);
});
