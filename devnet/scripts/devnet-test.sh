# Ephemeral Yaci devnet lifecycle for `just test`.
#
# Starts a throwaway devnet, waits until its Blockfrost-compatible API is
# serving, runs the integration test against it, then ALWAYS tears it down —
# the whole round-trip from a single `just test`, with no `just dev` first.
#
# Degrades gracefully when yaci-devkit is not installed, so CI without it (and
# the per-tool build/test smoke gate) stays green: the integration test then
# runs with no devnet and skips itself.
#
# Set CARDANO_INIT_REQUIRE_DEVNET=1 to turn every graceful skip into a hard
# failure. The end-to-end CI smoke test uses this so a green run proves the
# devnet actually came up and the seam ran — never a vacuous skip.
#
# AL-20 / RT-06. In strict mode this script additionally proves the PROTOCOL's own
# journey ran, not just the GiftCard scaffold example:
#   * it exports the explicit network profile CHAIN_MODE=yaci (decision 4: the
#     three labels are `memory` | `yaci` | `preprod`, an unknown value fails
#     closed) instead of letting a bare INDEXER_URL decide;
#   * it asks T22 (off-chain/tests/e2e/mission-yaci.test.ts) to drop a run
#     manifest and REFUSES to exit 0 unless that manifest shows the whole
#     CreateRoot → Pay → Delegate → Pay → Close → Close journey confirmed on
#     this devnet. A skip in the real phase is a failure, never a silent pass.
#
# Invoked via `sh scripts/devnet-test.sh` (no exec bit; see the interface
# contract). Yaci DevKit supports Linux x64 and macOS arm64 (not Windows).
set -eu

API_URL="http://localhost:8080/api/v1/"
LOG=".yaci-devnet.log"
# Where T22 writes its run manifest (read back below to prove it really ran).
MISSION_MANIFEST="$(pwd)/.mission-yaci-run.json"

# Genesis of the throwaway devnet. The epoch length is NOT cosmetic: a node can
# only convert slots to POSIX time up to the end of the current epoch, and
# `off-chain/src/chain/mesh-builder.ts` builds every mission transaction with a
# 900-slot validity window. Yaci DevKit's default 600-slot epochs make that
# window cross the forecast horizon, and the node answers
#   "Uncomputable slot arithmetic; transaction's validity bounds go beyond the
#    foreseeable end of the current era: PastHorizon ..."
# so NO mission transaction can ever be evaluated. A 86400-slot epoch (24 h at
# 1 s slots) leaves the 900-slot window far inside the horizon.
EPOCH_LENGTH="${YACI_EPOCH_LENGTH:-86400}"
SLOT_LENGTH="${YACI_SLOT_LENGTH:-1}"
BLOCK_TIME="${YACI_BLOCK_TIME:-1}"
. ./scripts/yaci-lock.sh
yaci_lock
# Clear evidence only after the previous run has finished verifying it.
rm -f "$MISSION_MANIFEST"

if ! command -v yaci-devkit >/dev/null 2>&1; then
  if [ -n "${CARDANO_INIT_REQUIRE_DEVNET:-}" ]; then
    echo "✗ yaci-devkit is not installed, but CARDANO_INIT_REQUIRE_DEVNET is set."
    echo "  Install it: npm install -g @bloxbean/yaci-devkit"
    exit 1
  fi
  echo "• yaci-devkit not installed — running the test without a devnet (it will skip)."
  echo "  Install it for the full integration test:"
  echo "  npm install -g @bloxbean/yaci-devkit"
  exec node integration.test.mjs
fi

DEVNET_PID=""

# Is any of these PIDs (or `-PGID` process groups) still alive?
any_alive() {
  for p in "$@"; do kill -0 "$p" 2>/dev/null && return 0; done
  return 1
}

# The process tree under a PID, as it is right now.
process_tree() {
  ps -A -o pid= -o ppid= | awk -v root="$1" '
    { parent[$1] = $2 }
    END {
      keep[root] = 1
      do { n = 0; for (p in parent) if (!(p in keep) && (parent[p] in keep)) { keep[p] = 1; n++ } } while (n)
      for (p in keep) print p
    }'
}

# Stop the whole devnet. The npm CLI has no `down` command, and killing just
# the `yaci-devkit` wrapper orphans the `yaci-cli` it spawned, which keeps
# running (and restarts the node it supervises). The devnet normally runs in
# its own process group (see below): the wrapper, yaci-cli and every component
# (cardano-node, submit-api, ogmios, yaci-store). Signal the group, give it
# 15s to shut down, then force it. Without a group of its own, fall back to
# the process trees under the wrapper and under yaci-cli (found via its PID
# file, as a Ctrl-C may already have killed the wrapper and orphaned it).
# Upstream: https://github.com/bloxbean/yaci-devkit/issues/220
stop_devnet() {
  [ -n "$DEVNET_PID" ] || return 0
  if kill -0 "-$DEVNET_PID" 2>/dev/null; then
    set -- "-$DEVNET_PID"
  else
    cli_pid=""
    if [ -f "$YACI_PIDFILE" ]; then
      cli_pid="$(cat "$YACI_PIDFILE")"
      ps -p "$cli_pid" -o comm= 2>/dev/null | grep -q yaci-cli || cli_pid=""
    fi
    # shellcheck disable=SC2046 # one PID per word
    set -- $(process_tree "$DEVNET_PID") ${cli_pid:+$(process_tree "$cli_pid")}
  fi
  [ "$#" -gt 0 ] || return 0
  kill -TERM "$@" 2>/dev/null || true
  waited=0
  while any_alive "$@" && [ "$waited" -lt 15 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  kill -KILL "$@" 2>/dev/null || true
  # The wrapper removes its PID file only when yaci-cli exits cleanly. A stale
  # one would make the next `yaci-devkit` run kill whatever process reuses
  # that PID.
  if [ -f "$YACI_PIDFILE" ] && ! kill -0 "$(cat "$YACI_PIDFILE")" 2>/dev/null; then
    rm -f "$YACI_PIDFILE"
  fi
}

# The exit status: the script's own, or the signal's 128+n (a trap's `$?` is
# the interrupted command's, so Ctrl-C would otherwise exit 0).
teardown() {
  status=${1:-$?}
  trap - EXIT INT TERM # run once, even when a signal's exit re-fires EXIT
  if [ "$status" -ne 0 ]; then
    # Yaci's startup log contains temporary private keys. Keep the failing
    # assertion visible instead of printing the last 80 lines of that log.
    echo "✗ Yaci failed during $stage (exit $status). See the error above." >&2
    if [ "$stage" = "startup" ]; then
      if grep -Eqi 'address (already )?in use' "$LOG" 2>/dev/null; then
        echo "Port in use. Stop the local demo with 'just frontend-stop' and check port 3001." >&2
      fi
      echo "Local startup log: devnet/$LOG (contains temporary keys, do not share)." >&2
    fi
  fi
  echo "Tearing down the ephemeral devnet ..."
  stop_devnet
  exit "$status"
}
stage=startup
trap teardown EXIT
trap 'teardown 130' INT
trap 'teardown 143' TERM

echo "Starting ephemeral Yaci devnet (logs: $LOG) ..."
# Start the devnet in its own process group (its PGID is its PID), so
# stop_devnet can stop all of it at once. `setsid` does this on Linux; job
# control does it elsewhere (macOS), but dash turns job control off when
# there is no terminal, as in CI.
DEVKIT_ARGS="--enable-yaci-store --epoch-length $EPOCH_LENGTH --slot-length $SLOT_LENGTH --block-time $BLOCK_TIME"
echo "  genesis: epoch-length=$EPOCH_LENGTH slot-length=$SLOT_LENGTH block-time=$BLOCK_TIME"
if command -v setsid >/dev/null 2>&1; then
  # shellcheck disable=SC2086 # word splitting is intended for the flag list
  nohup setsid yaci-devkit up $DEVKIT_ARGS 9>&- >"$LOG" 2>&1 &
else
  set -m 2>/dev/null
  # shellcheck disable=SC2086 # word splitting is intended for the flag list
  nohup yaci-devkit up $DEVKIT_ARGS 9>&- >"$LOG" 2>&1 &
  set +m
fi
DEVNET_PID=$!

echo "Waiting for the devnet node, indexer and faucet (up to 150s) ..."
node -e "
const url = '${API_URL}blocks/latest';
const adminUrl = 'http://localhost:10000/local-cluster/api/admin/devnet/tip';
const faucetUrl = 'http://localhost:10000/local-cluster/api/addresses/topup';
// An enterprise address with an all-zero key hash. Nobody can spend from it,
// so the probe's ADA never shows up in a test wallet.
const probeAddress = 'addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t';
const deadline = Date.now() + 150000;
let firstHeight;
let chainReady = false;
let lastTip = 'no response';
let lastFaucet = 'no response';
let faucetAttempt = 0;
const probe = async () => {
  try {
    if (!chainReady) {
      const [res, admin] = await Promise.all([
        fetch(url, { signal: AbortSignal.timeout(5000) }),
        fetch(adminUrl, { signal: AbortSignal.timeout(5000) }),
      ]);
      lastTip = 'indexer HTTP ' + res.status + ', admin HTTP ' + admin.status;
      if (res.ok && admin.ok) {
        const block = await res.json();
        const { tips } = await admin.json();
        const tip = tips?.find((value) => value.nodeName === 'node-1');
        lastTip += ', node height ' + tip?.blockNumber + ', indexer height ' + block.height;
        if (Number.isInteger(tip?.blockNumber) && tip.blockNumber >= 0 &&
            Number.isInteger(block.height) && block.height >= 0) {
          firstHeight ??= tip.blockNumber;
          // HTTP 200 (including a genesis/bootstrapped tip) is not readiness:
          // wait for the live node to forge and the indexer to catch up.
          chainReady = tip.blockNumber > firstHeight && block.height >= firstHeight;
        }
      }
    }
    // A moving chain doesn't mean the faucet can submit yet: on slow machines
    // its first top-ups fail with HTTP 500. Wait for one to succeed (it returns
    // once the transaction is in a block).
    if (chainReady) {
      const res = await fetch(faucetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: probeAddress, adaAmount: 2 }),
        signal: AbortSignal.timeout(20000),
      });
      const body = await res.text();
      // AL-20 point 4: the faucet failed intermittently in two audit runs with
      // the cause never isolated, so EVERY attempt is printed with its status and
      // body. It also answers HTTP 200 with {"status": false} on some failures,
      // which a bare res.ok reads as success.
      let acknowledged = res.ok;
      try {
        const parsed = JSON.parse(body);
        if (typeof parsed.status === 'boolean') acknowledged = res.ok && parsed.status;
      } catch { /* not JSON: the status code is all we have */ }
      faucetAttempt += 1;
      console.log('  faucet attempt ' + faucetAttempt + ': HTTP ' + res.status +
        ' ' + body.slice(0, 200).replace(/\s+/g, ' '));
      if (acknowledged) process.exit(0);
      lastFaucet = 'HTTP ' + res.status + ' ' + body.slice(0, 300);
    }
  } catch (err) {
    if (chainReady) {
      faucetAttempt += 1;
      lastFaucet = String(err);
      console.log('  faucet attempt ' + faucetAttempt + ' threw: ' + lastFaucet);
    } else {
      lastTip = err.cause?.code ?? err.message;
    }
  }
  if (Date.now() > deadline) {
    console.error(chainReady
      ? 'timed out waiting for the devnet faucet (last response: ' + lastFaucet + ')'
      : 'timed out waiting for the devnet node and indexer (' + lastTip + ')');
    process.exit(1);
  }
  setTimeout(probe, 3000);
};
probe();
" || { echo "✗ Devnet did not become ready."; exit 1; }

# Devnet is up. Point the test at it explicitly (overrides ../.env) and run the
# standalone smoke test.
stage="indexer and blueprint checks"
INDEXER_URL="$API_URL" node integration.test.mjs

# Run any off-chain or fullstack component's suite against this devnet too.
#
# CHAIN_MODE=yaci is the EXPLICIT network profile (decision 4). The integration
# and E2E suites gate on that label, not on a bare INDEXER_URL — that was the
# AL-20 defect, where a .env pointing at Demeter/preprod silently enabled tests
# named after the Yaci devnet.
ran_mission_e2e=0
for component in off-chain protocol; do
  if [ -f "../$component/Justfile" ]; then
    stage="$component integration and E2E tests"
    echo "Running $component integration + E2E tests against the devnet (CHAIN_MODE=yaci) ..."
    CHAIN_MODE=yaci NETWORK=devnet CARDANO_NETWORK=devnet \
    DEMETER_API_KEY= BLOCKFROST_PROJECT_ID= \
    INDEXER_URL="$API_URL" \
    YACI_ADMIN_URL="http://localhost:10000" \
    MISSION_E2E_MANIFEST="$MISSION_MANIFEST" \
      just -f "../$component/Justfile" test
    ran_mission_e2e=1
  fi
done

# The protocol's own journey must have run. A green GiftCard smoke test is NOT a
# substitute: it exercises the scaffold example, not the `mission` validator.
stage="T22 manifest validation"
if [ -n "${CARDANO_INIT_REQUIRE_DEVNET:-}" ]; then
  if [ "$ran_mission_e2e" -eq 0 ]; then
    echo "✗ No off-chain component to run the mission E2E against, but CARDANO_INIT_REQUIRE_DEVNET is set."
    exit 1
  fi
  if [ ! -f "$MISSION_MANIFEST" ]; then
    echo "✗ The mission E2E (T22) left no run manifest at $MISSION_MANIFEST."
    echo "  Under CARDANO_INIT_REQUIRE_DEVNET the protocol journey must actually run on this"
    echo "  devnet; a skipped or absent T22 is a failure, not a pass."
    exit 1
  fi
  node -e "
    const fs = require('node:fs');
    const m = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    const expected = ['CreateRoot', 'Pay(root)', 'Delegate', 'Pay(child)', 'Close(root)', 'Close(child)'];
    const steps = (m.steps ?? []).map((s) => s.step);
    const problems = [];
    if (m.skipped !== false) problems.push('the manifest does not report skipped=false');
    if (m.network?.profile !== 'yaci') problems.push('profile is ' + m.network?.profile + ', not yaci');
    for (const step of expected) {
      const hit = (m.steps ?? []).find((s) => s.step === step);
      if (!hit) problems.push('missing confirmed step ' + step);
      else if (!/^[0-9a-f]{64}\$/.test(hit.txHash ?? '')) problems.push(step + ' has no tx hash');
    }
    if (!(m.rejections ?? []).length) problems.push('no out-of-policy rejection was exercised');
    if (problems.length) {
      console.error('✗ The mission E2E manifest does not prove the journey ran:');
      for (const p of problems) console.error('  - ' + p);
      process.exit(1);
    }
    console.log('✓ T22 mission journey confirmed on the Yaci devnet (profile=' + m.network.profile +
      ', magic=' + m.network.protocolMagic + '):');
    for (const s of m.steps) console.log('    ' + s.step + ' tx=' + s.txHash + ' fee=' + s.feeLovelace);
    for (const r of m.rejections) console.log('    rejected ' + r.case + ' at: ' + r.layer);
    console.log('    total fees: ' + m.totalFeeLovelace + ' lovelace');
  " "$MISSION_MANIFEST" || exit 1
fi
