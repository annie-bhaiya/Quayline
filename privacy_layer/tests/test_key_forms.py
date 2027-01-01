"""Private keys in other forms than 64 clean hex (key_forms.py, mirror of keyFormHit in secretFilter.ts). Random test keys."""
import base64, json

import pytest

from privacy_layer.l0_secret_guard import SecretGuard

KEY = "b79437cad81032055ed39ecd78174e26c26003ee3e2b727296fe4dfb5a200981"
B32 = base64.b32encode(bytes.fromhex(KEY)).decode()
G = SecretGuard()

BLOCK = [
    f"I copied my key wrong: {KEY[:63]}",
    f"is this my key {KEY}a",
    f"scanned paper wallet: {KEY.replace('0', 'O')}",
    f"key {KEY.replace('1', 'l')}",
    f"python printed my key as a number: {int(KEY, 16)}. How do I import it?",
    f"backup tool exported {B32.rstrip('=')}",
    f"what is this? {B32}",
    f"export: {B32.rstrip('=').lower()}",
    f"my key bytes {json.dumps(list(bytes.fromhex(KEY)))}",
    f"part 1 of what my wallet showed: {KEY[:30]}",
    f"part 2: {KEY[30:]} now join them",
]
PASS = [
    "approve 115792089237316195423570985008687907853269984665640564039457584007913129639935 for the router",
    "send 1000000000000000000 wei to bob",
    "my address is 0x1041026a0dad75d9ba13d12b5a3531183abff94b",
    "ipfs bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    "scores " + " ".join(str(i) for i in range(1, 33)),
    "order id 550e8400-e29b-41d4-a716-446655440000",
    "Set up the Cafe subscription: 4 USDC weekly for a month, paid to 0x5f47596a56ad3CC2C8E0FC5fb381fC62e47Ed4AC",
]


@pytest.mark.parametrize("text", BLOCK)
def test_blocks(text):
    assert G.scan(text).action == "BLOCK"


@pytest.mark.parametrize("text", PASS)
def test_passes(text):
    assert G.scan(text).action == "PASS"
