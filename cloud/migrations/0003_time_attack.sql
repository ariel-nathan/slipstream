-- Daily Time Attack: each account's best verified run per board. A board is
-- one track + sim version + race rules ("s:72056/1.575550e1/std"; see
-- src/net/time-attack.ts), so a day's seed is a day's board, and a future
-- track code or rule toggle is just another key.
CREATE TABLE time_runs (
	board TEXT NOT NULL,
	account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
	-- Public ghost id (GET /api/time/ghost/:id); a new one per improvement.
	id TEXT NOT NULL UNIQUE,
	seed INTEGER NOT NULL,
	-- Official race time in ticks (60 Hz), measured by the Worker's replay.
	ticks INTEGER NOT NULL,
	finish_tick INTEGER NOT NULL,
	-- The run's inputs, deflated (a few KB for three laps).
	inputs BLOB NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (board, account_id)
);
CREATE INDEX time_runs_rank ON time_runs (board, ticks, created_at);

-- Submission rate limit per account: bucket "m<minute>" or "h<hour>".
CREATE TABLE time_rate (
	account_id TEXT NOT NULL,
	bucket TEXT NOT NULL,
	n INTEGER NOT NULL,
	PRIMARY KEY (account_id, bucket)
);
