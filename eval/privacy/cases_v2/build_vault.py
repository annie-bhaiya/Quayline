"""Build the synthetic user vault (vault_v1.yaml). Fixed RNG; all values are made up."""
import sys
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))   # repo root
from privacy_layer.tests.web3gen import Gen  # noqa: E402

g = Gen(20261112)
HERE = Path(__file__).resolve().parent


def contact(name, ens=None, phone=None, label=None):
    return {"name": name, "address": g.address(), "ens": ens, "phone": phone, "label": label}


vault = {
    "_note": "Synthetic test user. Every value is invented or randomly generated; none is a real person or wallet.",
    "user": {
        "name": "Priya Sharma",
        "email": "priya.sharma.test@example.com",
        "phone": "+91 98450 31277",
        "saved_address": "Flat 12B, Lake View Residency, Indiranagar, Bengaluru 560038",
        "addresses": {"main": g.address(), "cold": g.address(), "trading": g.address()},
        "ens": ["priyasharma.eth", "pri.base.eth"],
        "handles": {"farcaster": "@priyaonchain", "twitter": "@priya_sharma_dev", "lens": "priyas.lens"},
    },
    "contacts": [
        contact("Rahul Verma", "rahulverma.eth", "+91 99001 42876", "brother"),
        contact("Ananya Iyer", "ananya.eth", "+91 98861 20354", "flatmate"),
        contact("Karan Mehta", None, "+91 97390 66218", "landlord"),
        contact("Sneha Kapoor", "snehak.eth", None, "colleague"),
        contact("Alex Chen", "alexchen.eth", "+1 415 555 0142", "client"),
        contact("Alex Kumar", None, "+91 90080 11473", "gym friend"),
        contact("Meera Nair", "meera.eth", None, "salary payer"),
        contact("Vikram Rao", None, "+91 98200 55931", "accountant"),
    ],
}

if __name__ == "__main__":
    with open(HERE / "vault_v1.yaml", "w") as f:
        yaml.safe_dump(vault, f, sort_keys=False, allow_unicode=True, width=200)
    print("wrote vault_v1.yaml")
