#!/usr/bin/env bash
# new-account.sh [--force]
# Make two fresh TEST accounts: A (payer, policy owner) and B (the contact "Test B", also used for the account-switch test).
# Keys go to $HOME/wallet-testing/keys/test-account-{A,B}.key (chmod 600). Only the addresses are printed. Never prints a key.
# Refuses to overwrite existing keys unless --force (an overwritten key cannot be recovered: move test funds away first).
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need cast "Install Foundry: https://getfoundry.sh (then run foundryup)."
need node "Install Node.js 22 or newer."
FORCE=0; [ "${1:-}" = --force ] && FORCE=1
ensure_wt
umask 077
for n in A B; do
  k="$WT/keys/test-account-$n.key"
  if [ -s "$k" ] && [ $FORCE = 0 ]; then echo "test account $n already exists: $(addr $n)   (use --force to replace it)"; continue; fi
  # cast prints the key as JSON on stdout; it goes straight into node, which writes the files and prints only the address.
  cast wallet new --json | node -e '
    const fs = require("fs");
    let j = JSON.parse(fs.readFileSync(0, "utf8")); if (j && j.data) j = j.data; const w = Array.isArray(j) ? j[0] : j;
    const key = String(w.private_key ?? w.privateKey ?? ""), address = String(w.address ?? "");
    if (!/^0x[0-9a-fA-F]{64}$/.test(key) || !/^0x[0-9a-fA-F]{40}$/.test(address)) { console.error("unexpected output from cast wallet new"); process.exit(1); }
    fs.writeFileSync(process.argv[1] + ".key", key + "\n", { mode: 0o600 });
    fs.writeFileSync(process.argv[1] + ".address", address + "\n", { mode: 0o600 });' "$WT/keys/test-account-$n"
  chmod 600 "$WT/keys/test-account-$n.key" "$WT/keys/test-account-$n.address"
  # check the key really belongs to the address (the key stays in a variable, never printed)
  key=$(tr -d '\n' < "$k"); derived=$(cast wallet address --private-key "$key" 2>/dev/null || true); unset key
  [ -n "$derived" ] && [ "${derived,,}" = "$(addr $n | tr 'A-F' 'a-f')" ] || die "key/address check failed for $n"
  echo "test account $n: $(addr $n)"
done
echo "keys: $WT/keys/ (chmod 600). Import them with the clipboard method in the README; never paste them into a chat, ticket or file."
