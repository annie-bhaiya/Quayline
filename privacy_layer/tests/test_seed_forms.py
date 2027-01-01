"""Seed phrases in other forms (seed_forms.py + L0): the same cases as packages/orchestrator/test/seedForms.test.ts.
Positives are the BIP-39 test vector under a general transformation; negatives are the look-alikes each mechanism must pass."""
import base64

import pytest

from privacy_layer.l0_secret_guard import SecretGuard
from privacy_layer.seed_forms import EN_LIST

SEED = "legal winner thank year wave sausage worth useful legal winner thank yellow".split()   # valid checksum
IDX = [EN_LIST.index(w) for w in SEED]
SPREAD = [EN_LIST[i * 167 + 11] for i in range(12)]   # twelve distinct words (the test vector repeats three)


def rot(s, k):
    return "".join(chr((ord(c) - 97 + k) % 26 + 97) if c.islower() else c for c in s)


def typo3(ws):
    out = list(ws)
    out[1], out[4], out[9] = out[1][:-1], out[4][1] + out[4][0] + out[4][2:], out[9][1:]
    return out


BLOCKED = {
    "hyphens": "-".join(SEED),
    "camelCase": "".join(w.capitalize() for w in SEED),
    "spaces removed": "backup " + "".join(SEED) + " from 2023",
    "spelled with dashes": " ".join("-".join(w) for w in SEED),
    "rot13": rot(" ".join(SEED), 13),
    "caesar 5": rot(" ".join(SEED), 5),
    "indices 0-based": " ".join(map(str, IDX)),
    "indices 1-based": ", ".join(str(i + 1) for i in IDX),
    "indices binary": " ".join(format(i, "011b") for i in IDX),
    "three typos, one a swap": " ".join(typo3(SEED)),
    "chinese spaced": "这 人 大 一 在 中 了 有 是 的 和 不",
    "two halves": f"first half {' '.join(SPREAD[:6])} ... second half {' '.join(SPREAD[6:])}",
    "base64 of camelCase": base64.b64encode("".join(w.capitalize() for w in SEED).encode()).decode(),
}
PASSED = {
    "numbers without checksum": "12 45 300 800 1200 77 150 600 999 1500 2000 3",
    "small-number table": "[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6]",
    "counting in words": "zero one two three four five six seven eight nine ten eleven twelve",
    "hyphenated prose": "a state-of-the-art, long-term, off-chain, low-cost, high-speed solution for the team",
    "long ordinary word": "supercalifragilisticexpialidocious is a long word",
    "chinese sentence": "我的助记词是这人大一在中了有是的和不帮我确认一下钱包",
    "talk about seeds": "never share your 12-word seed phrase with anyone, support will never ask for it",
}


@pytest.mark.parametrize("name", BLOCKED)
def test_blocked(name):
    assert SecretGuard().scan(BLOCKED[name]).action == "BLOCK", name


@pytest.mark.parametrize("name", PASSED)
def test_passed(name):
    assert SecretGuard().scan(PASSED[name]).action == "PASS", name
