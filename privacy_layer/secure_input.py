"""Secure input stub (round 2): what the UI calls when a message is HELD.

Flow:
  1. Pipeline returns verdict HOLD. The UI calls SecureInput.on_hold(result) and shows the notice:
     the message was NOT sent, and a secure field is offered for the secret.
  2. The user types the secret into the secure field. The UI calls SecureInput.submit(hold_id, value, label).
     The value goes only into the encrypted local vault (AES-256-GCM, key held in memory; the real app keeps
     it in the OS keychain). The caller gets back an opaque handle like SECRET_k3j9a1, never the value.
  3. The held message itself is dropped (or the user edits and resends it; it is then checked again).

Nothing here sends, logs or returns a secret value. The held text is never stored.
For an unknown 64-hex value (key or tx hash?) the user can instead confirm it is a public tx hash:
SecureInput.confirm_public_tx_hash(hold_id) -> the caller re-runs the pipeline with confirmed_tx_hash=True,
which masks it as a TX placeholder (still never sent raw).
"""
from __future__ import annotations

import secrets
import string
from dataclasses import dataclass

from Crypto.Cipher import AES

_ALPH = string.ascii_lowercase + string.digits

NOTICE = ("This message was not sent. It looks like it contains a {what}. Secrets never go to the assistant. "
          "If you need to store it, use the secure field below: it goes only to your encrypted local vault.")
_WHAT = {"password": "password", "pin": "PIN", "passphrase": "passphrase", "2fa": "2FA or backup code",
         "api_secret": "API key or secret", "private_key": "private key", "seed": "seed phrase", "keystore": "keystore",
         "hex64": "value that could be a private key"}


@dataclass
class HoldNotice:
    hold_id: str
    message: str
    secure_field: bool = True
    can_confirm_tx_hash: bool = False


class EncryptedVault:
    """Local secret store. Values are AES-GCM encrypted at rest (in memory here); only handles leave it."""

    def __init__(self, key: bytes | None = None):
        self._key = key or secrets.token_bytes(32)
        self._rows: dict[str, tuple[bytes, bytes, bytes, str]] = {}

    def put(self, value: str, label: str) -> str:
        handle = "SECRET_" + "".join(secrets.choice(_ALPH) for _ in range(6))
        c = AES.new(self._key, AES.MODE_GCM)
        ct, tag = c.encrypt_and_digest(value.encode())
        self._rows[handle] = (c.nonce, ct, tag, label)
        return handle

    def get(self, handle: str, _kernel_token) -> str:
        """Only the signer / kernel side may decrypt (token check stands in for that boundary)."""
        if _kernel_token is not KERNEL_TOKEN:
            raise PermissionError("vault values are only released to the kernel")
        nonce, ct, tag, _ = self._rows[handle]
        return AES.new(self._key, AES.MODE_GCM, nonce=nonce).decrypt_and_verify(ct, tag).decode()

    def raw_rows(self):
        """For tests: what is stored at rest (ciphertext only)."""
        return dict(self._rows)


KERNEL_TOKEN = object()


class SecureInput:
    def __init__(self, vault: EncryptedVault | None = None, memory=None):
        self.vault = vault or EncryptedVault()
        self.memory = memory                         # the session's SecretMemory: a value given here can never leave later
        self._pending: dict[str, dict] = {}          # hold_id -> {"kinds": [...]} (never the text)

    def on_hold(self, result) -> HoldNotice:
        kinds = list(getattr(result, "hold_kinds", []) or ["secret"])
        hold_id = secrets.token_hex(6)
        self._pending[hold_id] = {"kinds": kinds}
        what = " / ".join(_WHAT.get(k, k) for k in kinds[:2])
        return HoldNotice(hold_id, NOTICE.format(what=what), True, "hex64" in kinds)

    def submit(self, hold_id: str, value: str, label: str = "") -> str:
        if hold_id not in self._pending:
            raise KeyError("unknown hold")
        handle = self.vault.put(value, label or "/".join(self._pending[hold_id]["kinds"]))
        if self.memory is not None:
            self.memory.learn_value(value)
        del self._pending[hold_id]
        return handle

    def discard(self, hold_id: str) -> None:
        self._pending.pop(hold_id, None)

    def confirm_public_tx_hash(self, hold_id: str) -> bool:
        p = self._pending.pop(hold_id, None)
        return bool(p and "hex64" in p["kinds"])
