#!/usr/bin/env bash
# Regenerates artifacts.json from Fixtures.sol (needs forge; solc is fetched by foundry).
set -euo pipefail
export PATH="$PATH:$HOME/.foundry/bin"
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"; mkdir -p "$TMP/src"; cp "$HERE/Fixtures.sol" "$TMP/src/"
printf '[profile.default]\nsrc="src"\nout="out"\nevm_version="cancun"\n' > "$TMP/foundry.toml"
(cd "$TMP" && forge build >/dev/null)
node -e '
const fs=require("fs");const o={};
for(const n of ["MaliciousToken","Child","Spawner","Weird","Forwarder"]){const a=JSON.parse(fs.readFileSync(process.argv[1]+`/out/Fixtures.sol/${n}.json`));o[n]={abi:a.abi,bytecode:a.bytecode.object};}
fs.writeFileSync(process.argv[2],JSON.stringify(o));' "$TMP" "$HERE/artifacts.json"
