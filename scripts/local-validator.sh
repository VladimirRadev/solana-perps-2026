#!/usr/bin/env bash
# Local test bed for scripts/e2e-local.ts: a solana-test-validator that clones the real devnet pm-AMM program,
# Metaplex, the mUSDC mint and two funded mUSDC token accounts, loads the Strike program, and writes a synthetic
# Pyth SOL/USD push account at the real address (price and publish time from the arguments).
# Usage: scripts/local-validator.sh <publish_time unix> <price in 1e-8 USD>
set -euo pipefail
PUBLISH_TS=$1
PRICE=$2
LEDGER=${LEDGER:-/tmp/strike-ledger}
SO=${STRIKE_SO:-$HOME/.cache/strike-deploy/strike.so}
export PATH=$HOME/.local/share/solana/install/active_release/bin:$PATH
PYTH_JSON=$(mktemp --suffix=.json)
node -e '
const [ts, price, out] = process.argv.slice(1);
// real devnet account bytes (1 Dec 2026), with price, publish_time and prev_publish_time replaced
const b = Buffer.from("IvEjY51+9M1gMUcENA3t3zcf1CRyFI8kjp0abRpesqw6zYt/1dayQwHvDYtv2izrpB2hXUCV0do5Kg0vjtDGx7wPTPrIwoC1bbo1dbUBAAAA9woeAAAAAAD4////JwAPawAAAAAmAA9rAAAAAEbyrLQBAAAAlBMhAAAAAACKYn4fAAAAAAA=", "base64");
const o = 8 + 32 + 1 + 32;
b.writeBigInt64LE(BigInt(price), o);
b.writeBigInt64LE(BigInt(ts), o + 20);
b.writeBigInt64LE(BigInt(ts) - 1n, o + 28);
require("fs").writeFileSync(out, JSON.stringify({ pubkey: "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE", account: {
  lamports: 5000000000, data: [b.toString("base64"), "base64"], owner: "rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ",
  executable: false, rentEpoch: 0, space: b.length } }));
' "$PUBLISH_TS" "$PRICE" "$PYTH_JSON"
exec solana-test-validator --reset --quiet --ledger "$LEDGER" --url devnet \
  --clone-upgradeable-program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y \
  --clone-upgradeable-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s \
  --clone 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ \
  --clone C4afwwJzwNkbN8ZA9day1KianURkTSet1yzG5s5TsTRF \
  --clone 9HCUyjon7nqqr4Pu3XnmP64P8gr4HNoija4Mej4TjeT9 \
  --clone 8b3zL2mXyVC33xuobCRcDhSGxzFHm61HJvZWDEyYm7Dp \
  --account 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE "$PYTH_JSON" \
  --bpf-program B44oiLnJpiY5B6V1H7WTY2vKtYnYZZYhvfbh6GEFTckc "$SO"
