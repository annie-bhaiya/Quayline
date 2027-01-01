"""Secret memory: once the layer has stopped a secret, no later text or outbound payload may carry it again.

Every other layer judges one text at a time. Without memory, a value that was stopped because of its wording
("my wallet password is ...") passes a turn later as a bare token, a stopped seed passes as 8 of its 12 words, a stopped
key passes as 40 of its 64 hex characters, and all of them pass the egress firewall, which only knows vault values.

When a text is stopped (L0 BLOCK, HOLD, an egress block, or a value given to the secure field), the memory keeps
FINGERPRINTS of the secret material in it, never the material itself:
  - long values (keys, xprv / WIF, API secrets, signatures, seed words, long passwords): every WIN-character window of
    the value with everything but letters and digits removed, lowercased;
  - short values (PINs, short passwords, backup codes): the whole token.
A fingerprint is a keyed BLAKE2b hash (8 bytes) under a random per-session key, so the set is useless outside this
process and is dropped by new_session().

check(text) looks for any fingerprint in the raw, folded (homoglyph, zero-width), de-obfuscated, decoded
(base64 / hex / percent) and reversed forms of the text. It costs nothing while the memory is empty.

What is learned from a stopped text:
  - the characters L0 marked as the secret (finding spans), for seed and key kinds;
  - the value token at the end of a labelled finding ("password is X", "PIN: X");
  - every opaque run of 16+ characters with a digit in it (hex, base58, base64), except 0x + 40 hex (an address);
  - tokens that look like a value (a digit plus 4+ characters, or a symbol with letters), except numbers next to a
    unit or a token symbol ("5000 USDC"), which are amounts.
Limits: a secret that no layer ever stopped is not known here. A paraphrase or a cipher of a remembered value is not
caught. Tokens shorter than 4 characters are not remembered.
"""
from __future__ import annotations

import base64
import hashlib
import re
import secrets

from .normalize import decoded_segments, deobfuscate, fold
from . import seed_guard as SG

WIN = 10                    # window length over the squashed (letters + digits, lowercase) form
MIN_TOKEN = 4
MAX_LEARN = 20_000          # characters of one stopped text that are read
SEED_KINDS = ("seed",)
LABELLED = ("wallet_password", "bip39_passphrase", "hw_pin", "cex_api_secret", "backup_codes")
_OPAQUE = re.compile(r"[A-Za-z0-9+/=_-]{16,}")
_ADDRESS = re.compile(r"0x[0-9a-fA-F]{40}\Z")
_TOK = re.compile(r"\S+")
_STRIP = ".!?:;,'\"“”`()[]{}<>"
_UNIT = re.compile(r"\A(?:usdc|usdt|dai|eth|weth|wei|gwei|btc|matic|sol|usd|inr|eur|rs|dollars?|rupees?|tokens?|coins?|%|x|days?|weeks?|months?|years?|hours?|hrs?|mins?|minutes?|seconds?|secs?|blocks?|gas|bps|am|pm|k|m)\b", re.I)
_BEFORE_AMOUNT = re.compile(r"(?:[$₹€£#]|\b(?:block|chain ?id|nonce|gas|id|no\.?|number|year|invoice|order|ticket|step|eip|erc|line|page)\s*[:#=]?\s*)\Z", re.I)
_SINGLE = re.compile(r"(?:(?<=\s)|\A)(?:[A-Za-z0-9][\s.,_-]{1,2}){3,}[A-Za-z0-9](?=\s|\Z)")


def _squash(s: str) -> str:
    return re.sub(r"[^0-9a-z]", "", s.lower())


def _value_like(tok: str) -> bool:
    if len(tok) < MIN_TOKEN or tok.startswith(("http", "@", "#", "/", "./")):
        return False
    has_d, has_a = any(c.isdigit() for c in tok), any(c.isalpha() for c in tok)
    if has_d and has_a:
        return True
    if has_a and re.search(r"[^A-Za-z0-9\s]", tok) and len(tok) >= 6:
        return True
    return False


def _reencoded(run: str):
    """Texts a long opaque run may stand for: base64 -> text, base64 -> bytes as hex, hex -> text."""
    out = []
    core = run.rstrip("=")
    for alt in (core, core.replace("-", "+").replace("_", "/")):
        for cut in range(4):                                    # a piece of a longer base64 string starts at any phase
            body = alt[cut:]
            body = body[: len(body) - len(body) % 4]
            if len(body) < 12:
                continue
            try:
                raw = base64.b64decode(body, validate=True)
            except Exception:
                continue
            out.append(raw.hex())
            txt = raw.decode("latin-1")
            if sum(32 <= ord(c) < 127 for c in txt) >= 0.9 * len(txt):
                out.append(txt)
    h = run[2:] if run[:2].lower() == "0x" else run
    if len(h) >= 20 and len(h) % 2 == 0 and re.fullmatch(r"[0-9a-fA-F]+", h):
        txt = bytes.fromhex(h).decode("latin-1")
        if sum(32 <= ord(c) < 127 for c in txt) >= 0.9 * len(txt):
            out.append(txt)
    return out


class SecretMemory:
    def __init__(self, key: bytes | None = None):
        self._key = key or secrets.token_bytes(32)
        self._win: set[bytes] = set()        # windows of long values
        self._tok: set[bytes] = set()        # whole short values
        self.learned = 0                     # number of stopped texts learned from

    def __len__(self) -> int:
        return len(self._win) + len(self._tok)

    def _h(self, fam: bytes, s: str) -> bytes:
        return hashlib.blake2b(fam + s.encode("utf-8", "surrogatepass"), key=self._key, digest_size=8).digest()

    # ------------------------------------------------------------------ learning
    def _learn_long(self, value: str) -> None:
        q = _squash(value)
        if len(q) < WIN:
            if len(q) >= MIN_TOKEN:
                self._tok.add(self._h(b"t", q))
            return
        for i in range(len(q) - WIN + 1):
            self._win.add(self._h(b"w", q[i:i + WIN]))

    def _learn_token(self, tok: str) -> None:
        tok = tok.strip(_STRIP)
        if "=" in tok and not tok.startswith("="):
            tok = tok.split("=", 1)[1].strip(_STRIP)
        q = _squash(tok)
        if len(q) < MIN_TOKEN:
            return
        self._tok.add(self._h(b"t", q))
        if len(q) >= WIN:
            self._learn_long(tok)

    def learn_value(self, value: str) -> None:
        """A value known to be secret (typed into the secure field, or sent as the answer to "my password is")."""
        toks = _TOK.findall(value or "")
        if len(toks) == 1:
            self._learn_token(toks[0]); self._learn_long(toks[0])
        else:
            if len(_squash(value or "")) >= WIN:
                self._learn_long(value)
            for t in toks:
                if _value_like(t.strip(_STRIP)) or (t.strip(_STRIP).isdigit() and 4 <= len(t.strip(_STRIP)) <= 12):
                    self._learn_token(t)
        self.learned += bool(toks)

    def learn(self, text: str, findings=(), regions=(), skip=frozenset(), hex64: bool = False) -> None:
        """A text that was stopped. Only the SECRET material in it is remembered, never the rest of the message
        (the user's own address or a token symbol in a stopped message must still work afterwards).
          findings: L0 findings (.kind, .span into `text`): the marked characters are the secret.
          regions:  (start, end) character ranges to harvest value-like tokens from, when no span is known (HOLD: the
                    text right after each secret word). skip: character offsets of known non-secrets (vault hits, structured
                    identifiers, allowlisted public values); a token touching them is not remembered."""
        text = text[:MAX_LEARN]
        decoded = decoded_segments(text)
        for f in findings:
            if f.kind == "hex64_unknown" and not hex64:         # may be a public tx hash: the user is asked, nothing is remembered
                continue                                        # (hex64=True: it was assembled from several turns, so it is remembered)
            s, e = max(0, f.span[0]), min(len(text), f.span[1])
            piece = text[s:e]
            if f.kind.startswith(SEED_KINDS):
                if not f.kind.startswith("seed_model"):         # a rule's span is the seed itself; the seed model's covers a whole
                    self._learn_long(piece)                     # region with ordinary words in it: only its wordlist words below
                # the words of the seed, spaces and numbering removed
                ws = [w for w in re.findall(r"[a-z]+", fold(piece).text.lower()) if w in SG.WORDS["english"]]
                if len(ws) >= 3:
                    self._learn_long("".join(ws))
                    self._learn_long("".join(w[:4] for w in ws))   # the 4-letter form (each BIP-39 word is unique in 4 letters)
            elif f.kind in LABELLED:
                toks = _TOK.findall(piece)
                if toks:
                    self._learn_token(toks[-1])                 # the value sits at the end of a labelled finding
                if f.kind == "backup_codes":
                    for t in toks:
                        if any(c.isdigit() for c in t):
                            self._learn_token(t)
            else:
                self._learn_long(piece)
                for m in _OPAQUE.finditer(piece):               # the value without its label ("symKey=...", "\"ciphertext\": \"...\"")
                    self._learn_long(m.group(0))
            for dec, (ds, de), _enc in decoded:                 # found inside an encoded segment: remember the decoded form too
                if ds < e and de > s:
                    self._learn_long(dec)
                    ws = [w for w in re.findall(r"[a-z]+", dec.lower()) if w in SG.WORDS["english"]]
                    if len(ws) >= 6:
                        self._learn_long("".join(ws)); self._learn_long("".join(w[:4] for w in ws))
        for rs, re_ in regions:
            for m in _TOK.finditer(text, rs, min(re_, len(text))):
                if any(i in skip for i in range(m.start(), m.end())):
                    continue
                tok = m.group(0).strip(_STRIP)
                if tok.isdigit():
                    if not (4 <= len(tok) <= 12) or _UNIT.match(text[m.end():m.end() + 12].lstrip()) or _BEFORE_AMOUNT.search(text[max(0, m.start() - 16):m.start()]):
                        continue                                # an amount, a block number, a year: not a PIN
                    self._learn_token(tok)
                elif _value_like(tok) and not _ADDRESS.match(tok):
                    self._learn_token(tok)
            for m in re.finditer(r"[\"'“‘`]([^\"'”’`\n]{4,80})[\"'”’`]", text[rs:min(re_, len(text))]):   # a quoted value, even plain words
                q = m.group(1).strip()
                if not any(i in skip for i in range(rs + m.start(1), rs + m.end(1))):
                    self._learn_long(q) if len(_squash(q)) >= WIN else self._learn_token(q.replace(" ", ""))
            for m in _SINGLE.finditer(text, rs, min(re_, len(text))):   # "4 8 2 1 9 3"
                self._learn_token(re.sub(r"[\s.,_-]", "", m.group(0)))
        self.learned += 1

    # ------------------------------------------------------------------ checking
    def check(self, text: str) -> bool:
        """True if any remembered secret material is in the text, in any of its views."""
        if not self._win and not self._tok:
            return False
        views = [text]
        for t in (fold(text).text, deobfuscate(text).text):
            if t not in views:
                views.append(t)
        views += [dec for dec, _span, _enc in decoded_segments(text)]
        if self._win:
            # re-encoded forms the generic decoder does not always surface: base64 of the value's text or of its bytes,
            # and hex of its text
            for m in _OPAQUE.finditer(text):
                run = m.group(0)
                for cand in _reencoded(run):
                    q = _squash(cand)
                    for i in range(len(q) - WIN + 1):
                        if self._h(b"w", q[i:i + WIN]) in self._win:
                            return True
        for v in views:
            q = _squash(v)
            if self._win:
                for s in (q, q[::-1]):
                    for i in range(len(s) - WIN + 1):
                        if self._h(b"w", s[i:i + WIN]) in self._win:
                            return True
            if self._tok:
                for m in _TOK.finditer(v):
                    tok = m.group(0).strip(_STRIP)
                    if "=" in tok and not tok.startswith("="):
                        tok = tok.split("=", 1)[1].strip(_STRIP)
                    t = _squash(tok)
                    if len(t) >= MIN_TOKEN and (self._h(b"t", t) in self._tok or self._h(b"t", t[::-1]) in self._tok):
                        return True
                for m in re.finditer(r"\d{4,12}", v):          # a PIN glued to other characters ("pin482193", "#482193")
                    if self._h(b"t", m.group(0)) in self._tok:
                        return True
                for m in _SINGLE.finditer(v):
                    if self._h(b"t", _squash(m.group(0))) in self._tok:
                        return True
        return False
