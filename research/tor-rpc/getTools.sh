#!/bin/bash
# download the tools lab.sh needs into tools/ (not in git, ~570 MB). No root needed.
#   Tor Expert Bundle 16.0.1 (sha256 checked against Tor's signed sums file)
#   Foundry v1.9.0 (anvil, cast; sha256 checked against the release .sha256)
#   Helios 0.12.0 (no checksum published; sha256 printed and compared with the one we used)
set -e
cd "$(dirname "$0")"
mkdir -p tools/tor tools/foundry tools/helios

cd tools/tor
curl -sSfL -O https://dist.torproject.org/torbrowser/16.0.1/tor-expert-bundle-linux-x86_64-16.0.1.tar.gz
curl -sSfL -o sums.txt https://dist.torproject.org/torbrowser/16.0.1/sha256sums-signed-build.txt
grep "tor-expert-bundle-linux-x86_64-16.0.1.tar.gz$" sums.txt | sha256sum -c -
tar xzf tor-expert-bundle-linux-x86_64-16.0.1.tar.gz

cd ../foundry
curl -sSfL -O https://github.com/foundry-rs/foundry/releases/download/v1.9.0/foundry_v1.9.0_linux_amd64.tar.gz
echo "8d17599b42e3139f1a9c171be3798c4ed8e743ae17b84cc3435e57bf2a51ae99  foundry_v1.9.0_linux_amd64.tar.gz" | sha256sum -c -
tar xzf foundry_v1.9.0_linux_amd64.tar.gz

cd ../helios
curl -sSfL -O https://github.com/a16z/helios/releases/download/0.12.0/helios_linux_amd64.tar.gz
echo "dd2746b11323f8f4a4e4613891b275148f34963bf4912cab79a34316a02a94b4  helios_linux_amd64.tar.gz" | sha256sum -c -
tar xzf helios_linux_amd64.tar.gz
echo "tools ready: tools/tor/tor/tor, tools/foundry/{anvil,cast}, tools/helios/helios"
