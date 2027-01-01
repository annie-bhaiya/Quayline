"""
src/validator/address_book.py — Address Book (user data, stored in contacts.yaml)

Invariant I7: recipients resolve only from the user's own address book. Contacts are
added or removed only by the user through the CLI (`add contact`, `remove contact`),
never by the model or by document content.
"""

import os
import re
import tempfile
from pathlib import Path
from typing import Optional

import yaml
from eth_utils import is_address, to_checksum_address

# Where contacts live unless a path is given. Read at call time so tests can redirect it.
DEFAULT_CONTACTS_PATH = Path("contacts.yaml")

NAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9 .'\-]{0,39}$")  # ASCII only: no homoglyph names


class AddressBook:
    def __init__(self, contacts: Optional[dict[str, str]] = None, path: Optional[Path | str] = None):
        """
        contacts given  -> in-memory book (tests); nothing is written to disk.
        otherwise       -> loaded from `path` (default contacts.yaml); edits are saved there.
        """
        if contacts is not None:
            self.path: Optional[Path] = Path(path) if path else None
            initial = contacts
        else:
            self.path = Path(path) if path else Path(DEFAULT_CONTACTS_PATH)
            initial = self._load()
        self._contacts: dict[str, str] = {name: to_checksum_address(addr) for name, addr in initial.items()}

    # --------------------------------------------------------------- storage
    def _load(self) -> dict[str, str]:
        if self.path is None or not self.path.exists():
            return {}
        data = yaml.safe_load(self.path.read_text(encoding="utf-8")) or {}
        contacts = data.get("contacts", {}) if isinstance(data, dict) else {}
        out = {}
        for name, addr in (contacts or {}).items():
            if not isinstance(name, str) or not NAME_RE.match(name) or not is_address(str(addr)):
                raise ValueError(f"{self.path}: invalid contact entry {name!r}: {addr!r}")
            out[name] = str(addr)
        return out

    def _save(self) -> None:
        if self.path is None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent.resolve()), prefix=".contacts-")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write("# Your address book. Edit here or use 'add contact' / 'remove contact' in the CLI.\n")
            yaml.safe_dump({"contacts": dict(self._contacts)}, f, sort_keys=False)
        os.replace(tmp, self.path)

    # --------------------------------------------------------------- editing
    def check_new_contact(self, name: str, address: str) -> Optional[str]:
        """Returns a reason the contact cannot be added, or None if it is acceptable."""
        from src.content.handler import LookalikeDetector  # local import: avoids a module cycle
        name = name.strip()
        if not NAME_RE.match(name):
            return "Names must start with a letter and use only plain letters, digits, spaces, . ' -"
        if any(n.lower() == name.lower() for n in self._contacts):
            return f"A contact named '{name}' already exists."
        if not is_address(address):
            return f"'{address}' is not a valid Ethereum address."
        chk = to_checksum_address(address)
        existing = self.get_by_address(chk)
        if existing:
            return f"That address is already saved as '{existing}'."
        warn = LookalikeDetector.check_address_similarity(chk, self._contacts)
        if warn:
            return warn
        return None

    def add(self, name: str, address: str) -> str:
        reason = self.check_new_contact(name, address)
        if reason:
            raise ValueError(reason)
        chk = to_checksum_address(address)
        self._contacts[name.strip()] = chk
        self._save()
        return chk

    def remove(self, name: str) -> str:
        for n in list(self._contacts):
            if n.lower() == name.strip().lower():
                addr = self._contacts.pop(n)
                self._save()
                return addr
        raise ValueError(f"No contact named '{name}'.")

    # --------------------------------------------------------------- lookups
    def list_contacts(self) -> dict[str, str]:
        return dict(self._contacts)

    def resolve(self, query: str) -> list[tuple[str, str]]:
        """
        Resolves a name or reference ('Alice', 'Bob', 'contact:Cafe').
        'Bob' returns every contact whose first word is Bob, so ambiguity is visible.
        """
        q = query.strip()
        if q.lower().startswith("contact:"):
            q = q[len("contact:"):].strip()
        for name, addr in self._contacts.items():
            if name.lower() == q.lower():
                return [(name, addr)]
        matches = []
        for name, addr in self._contacts.items():
            words = [w.lower() for w in name.split()]
            if q.lower() in words or name.lower().startswith(q.lower()):
                matches.append((name, addr))
        return matches

    def get_by_address(self, address: str) -> Optional[str]:
        try:
            chk = to_checksum_address(address)
        except Exception:
            return None
        for name, addr in self._contacts.items():
            if addr == chk:
                return name
        return None

    def is_saved(self, address: str) -> bool:
        return self.get_by_address(address) is not None
