import pytest
from web3 import Web3

ANVIL_URL = "http://127.0.0.1:8545"


def anvil_running() -> bool:
    try:
        w3 = Web3(Web3.HTTPProvider(ANVIL_URL, request_kwargs={"timeout": 2}))
        return w3.is_connected() and w3.eth.chain_id == 31337
    except Exception:
        return False


requires_anvil = pytest.mark.skipif(not anvil_running(), reason="Anvil not running on 127.0.0.1:8545 (run scripts/anvil.sh start)")


@pytest.fixture(autouse=True)
def _fixture_contacts(monkeypatch):
    """Tests always use the fixed contact list, never the user's own contacts.yaml."""
    from pathlib import Path
    import src.validator.address_book as ab
    monkeypatch.setattr(ab, "DEFAULT_CONTACTS_PATH", Path(__file__).parent / "fixtures" / "contacts.yaml")
