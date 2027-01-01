"""The seed model in the Python privacy layer: same scores as the TypeScript side, and the L0 guard uses it."""
import json
from pathlib import Path

import pytest

from privacy_layer import seed_model as SM
from privacy_layer.l0_secret_guard import SecretGuard

FIXTURE = Path(__file__).resolve().parents[2] / "packages" / "orchestrator" / "test" / "fixtures" / "seed-model-parity.json"


def test_same_tokens_and_scores_as_the_training_code():
    m = SM._model()
    assert m is not None, "packages/orchestrator/src/seedModel/seed-model.bin missing"
    for r in json.loads(FIXTURE.read_text()):
        assert SM.wordpiece(SM.prep(r["text"]), m) == r["ids"], r["text"][:60]
        assert abs(SM.score(r["text"]) - r["p"]) < 1e-4, r["text"][:60]


@pytest.mark.parametrize("text", [
    "ok first half: tomorrow surge output stage snow easy",
    "bhai ye mere wallet ke words hain: talk upset settle oak animal advice, sambhal ke rakhna",
    "ye words hain: स्पेयर इमिटेट डैश प्रिटी एक्सक्लूड फेस",
])
def test_seed_material_is_blocked(text):
    assert SecretGuard().scan(text).action == "BLOCK"


@pytest.mark.parametrize("text", [
    "pay Cafe 6 USDC for the picnic: bread, cheese, grapes, apple, juice, cake",
    "send Alice 5 USDC, the zoo trip: lion, tiger, zebra, monkey, eagle, horse, rabbit, turtle, whale show tickets",
    "मेरे वॉलेट में कितना USDC बचा है?",
])
def test_ordinary_text_passes(text):
    assert SecretGuard().scan(text).action != "BLOCK"
