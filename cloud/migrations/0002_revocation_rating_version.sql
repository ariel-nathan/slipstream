-- Session revocation: every session token carries the generation it was
-- issued under and is only honoured while it matches. Rotating the device
-- secret (each sign-in with it) bumps the generation, which signs every
-- other session of the account out.
ALTER TABLE accounts ADD COLUMN token_gen INTEGER NOT NULL DEFAULT 0;

-- Ratings move by compare-and-set on this version, so two results for the
-- same account can never overwrite each other.
ALTER TABLE accounts ADD COLUMN rating_version INTEGER NOT NULL DEFAULT 0;
