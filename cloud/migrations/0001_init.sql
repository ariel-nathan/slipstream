-- Accounts are guest-first: created silently on the first visit and signed
-- in again with the device secret (stored hashed), a passkey, or (later) an
-- OAuth identity.
CREATE TABLE accounts (
	id TEXT PRIMARY KEY,
	secret_hash TEXT NOT NULL,
	name TEXT NOT NULL,
	-- Kart looks as a small JSON value (size-checked until Looks lands).
	looks TEXT,
	created_at INTEGER NOT NULL,
	last_seen INTEGER NOT NULL,
	-- OpenSkill (Plackett-Luce) rating.
	mu REAL NOT NULL DEFAULT 25,
	sigma REAL NOT NULL DEFAULT 8.333333333333334,
	ranked_races INTEGER NOT NULL DEFAULT 0,
	ranked_wins INTEGER NOT NULL DEFAULT 0,
	races INTEGER NOT NULL DEFAULT 0,
	wins INTEGER NOT NULL DEFAULT 0,
	podiums INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE passkeys (
	id TEXT PRIMARY KEY, -- credential id (base64url)
	account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
	public_key TEXT NOT NULL, -- COSE public key (base64url)
	counter INTEGER NOT NULL DEFAULT 0,
	transports TEXT,
	created_at INTEGER NOT NULL
);
CREATE INDEX passkeys_account ON passkeys (account_id);

-- Hook for OAuth providers (provider "google", subject = their user id).
CREATE TABLE identities (
	provider TEXT NOT NULL,
	subject TEXT NOT NULL,
	account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (provider, subject)
);

-- One row per finished race that had at least one signed-in player.
CREATE TABLE matches (
	id TEXT PRIMARY KEY,
	room TEXT NOT NULL,
	kind TEXT NOT NULL,
	seed INTEGER NOT NULL,
	karts INTEGER NOT NULL,
	created_at INTEGER NOT NULL
);

CREATE TABLE match_players (
	match_id TEXT NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
	account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
	place INTEGER NOT NULL,
	finish_tick INTEGER NOT NULL,
	left_early INTEGER NOT NULL DEFAULT 0,
	mu_before REAL,
	sigma_before REAL,
	mu_after REAL,
	sigma_after REAL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (match_id, account_id)
);
CREATE INDEX match_players_recent ON match_players (account_id, created_at DESC);

-- Guest creation rate limit: accounts made per IP per hour.
CREATE TABLE guest_rate (
	ip TEXT NOT NULL,
	hour INTEGER NOT NULL,
	n INTEGER NOT NULL,
	PRIMARY KEY (ip, hour)
);
