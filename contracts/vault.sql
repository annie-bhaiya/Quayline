-- Encrypted vault schema (PDF §9 "What we store"). SQLite via better-sqlite3-multiple-ciphers.
-- Key: 32 random bytes hex, stored in the OS keychain (service "quayline", account "vault-key").
-- Opened with PRAGMA cipher='sqlcipher'; PRAGMA key="x'<hex>'".

CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);         -- schema_version, owner address

-- Address book: recipients come only from here (or the current turn / tagged content).
CREATE TABLE IF NOT EXISTS contacts (
  id          TEXT PRIMARY KEY,             -- "contact:alice"
  label       TEXT NOT NULL,                -- NFKC-normalised display name
  address     TEXT NOT NULL,                -- lowercase 0x hex
  prov        TEXT NOT NULL CHECK (prov IN ('ADDRESS_BOOK','ENS_VERIFIED','UNTRUSTED')),
  ens_name    TEXT,                         -- set when saved from a verified ENS lookup
  confirmed   INTEGER NOT NULL DEFAULT 1,   -- imported contacts start at 0 = UNTRUSTED until confirmed (PDF §14)
  created_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS contacts_address ON contacts(address);

CREATE TABLE IF NOT EXISTS memos (
  id          INTEGER PRIMARY KEY,
  approval_id TEXT,                         -- links a memo to the action it described
  text        TEXT NOT NULL,                -- never leaves the device, never in calldata
  created_at  INTEGER NOT NULL
);

-- Policy: one JSON document (contracts/kernel-protocol.md "Policy", minus `book`, which is derived from contacts).
-- Widening a limit requires an owner signature (EIP-191 over the canonical new policy) by the MetaMask owner key.
CREATE TABLE IF NOT EXISTS policy (
  version     INTEGER PRIMARY KEY,
  json        TEXT NOT NULL,
  owner_sig   TEXT,                         -- required when any cap/allowlist is widened vs previous version
  created_at  INTEGER NOT NULL
);

-- Settings screen toggles (PDF §9 "Policy settings screen").
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
-- keys: personal_data_to_local_model ('1' default), remote_model ('0' default), audit_retention_days ('30'),
--       memo_retention_days ('30'; '0' = memos are not stored at all)
-- Retention of every table: packages/vault/src/vault.ts RETENTION + applyRetention() (runs on open and daily).

-- Spend ledger, rolling 30 days (rows older than 30 days are purged on open), longer only while a budget window needs the rows
-- (V-042: the earliest start of an active budget window, at most 366 days back).
CREATE TABLE IF NOT EXISTS spend_ledger (
  id          INTEGER PRIMARY KEY,
  ts          INTEGER NOT NULL,
  token       TEXT NOT NULL,                -- token contract address (0x000… for ETH)
  amount      TEXT NOT NULL,                -- base units
  to_address  TEXT NOT NULL,
  mode        TEXT NOT NULL CHECK (mode IN ('A','B')),
  approval_id TEXT NOT NULL,
  tx_hash     TEXT,
  -- V-047: 'swap' = a token paid into a swap (to_address = the router). It counts towards the daily cap but is no payment to a
  -- payee: "last payment", payee filters and payment history never read it as one.
  kind        TEXT NOT NULL DEFAULT 'payment' CHECK (kind IN ('payment','swap')),
  -- V-044: the user's own label for this payment ("groceries"), chosen in the approval window; NULL = none. Never set by an agent.
  category    TEXT
);
CREATE INDEX IF NOT EXISTS spend_ledger_ts ON spend_ledger(ts);

-- Expense records the USER keeps ("groceries", "rent"); the semantic layer aggregates these. Unlike spend_ledger they are not
-- purged: "last month" and older must stay answerable. Written only from the user's window, never by an agent.
CREATE TABLE IF NOT EXISTS expenses (
  id          INTEGER PRIMARY KEY,
  day         TEXT NOT NULL,                -- local calendar date YYYY-MM-DD (user's timezone)
  token       TEXT NOT NULL,                -- token contract address, lowercase (0x000... for ETH)
  amount      TEXT NOT NULL,                -- base units
  category    TEXT,                         -- lowercase free label, e.g. "groceries"
  contact_id  TEXT,                         -- "contact:bob" when the expense is tied to a payee
  note        TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS expenses_day ON expenses(day);

-- Scheduled payments (V-031): a trigger over a standing permission. Created / deleted only from the approval window.
CREATE TABLE IF NOT EXISTS schedules (
  id               TEXT PRIMARY KEY,         -- "sched:alice-ab12"
  permission_id    TEXT NOT NULL,            -- "perm:..."
  amount           TEXT NOT NULL,            -- base units per run
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds >= 3600),
  next_due         INTEGER NOT NULL,
  last_run         INTEGER,
  last_tx          TEXT,
  last_attempt     INTEGER,
  attempts         INTEGER NOT NULL DEFAULT 0,
  missed           INTEGER NOT NULL DEFAULT 0,
  last_code        TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at       INTEGER NOT NULL,
  approval_id      TEXT                      -- V-033: the approval whose bound terms created it (agent-proposed); NULL = made in the approval window's schedules panel
);

-- Mode B standing permissions (ERC-7715 grants) as granted in MetaMask.
CREATE TABLE IF NOT EXISTS permissions (
  id              TEXT PRIMARY KEY,         -- "perm:podcast"
  delegate        TEXT NOT NULL,            -- session account address
  payee           TEXT NOT NULL,            -- recipient the redemptions may pay (recipient caveat)
  token           TEXT NOT NULL,
  period_amount   TEXT NOT NULL,
  period_seconds  INTEGER NOT NULL,
  start_ts        INTEGER NOT NULL,
  expiry_ts       INTEGER NOT NULL,
  delegation_json TEXT NOT NULL,            -- signed delegation (EIP-712) incl. caveats; '{}' once revoked or expired
  revoked         INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  -- V-015 (agent recurring payments). Vaults created before V-015 get these two columns via ALTER TABLE on open.
  source          TEXT NOT NULL DEFAULT 'chat' CHECK (source IN ('chat','agent')),  -- who proposed it: the chat, or a connected agent (MCP)
  agent_spend     INTEGER NOT NULL DEFAULT 0 CHECK (agent_spend IN (0,1))           -- V-015 "the agent may spend from this"; V-033: always written 0 and never read (agents cannot spend)
);

-- SIWE nonces already used (freshness).
-- Kept only until the message's Expiration Time (expires_at); older vaults get the column via ALTER TABLE on open.
CREATE TABLE IF NOT EXISTS siwe_nonces (nonce TEXT PRIMARY KEY, domain TEXT NOT NULL, ts INTEGER NOT NULL, expires_at INTEGER);
