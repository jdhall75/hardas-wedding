-- Self-serve hosts: an email address and a password (PBKDF2). The email is the login,
-- used in admins.login and sessions.login just like a mobile number.
CREATE TABLE IF NOT EXISTS accounts (
    login       TEXT PRIMARY KEY,           -- lowercased email address
    pw_hash     TEXT NOT NULL,              -- hex PBKDF2-SHA256
    pw_salt     TEXT NOT NULL,              -- hex, 16 random bytes
    pw_iter     INTEGER NOT NULL,
    created_at  INTEGER NOT NULL,
    ip          TEXT
);
CREATE INDEX IF NOT EXISTS idx_accounts_ip ON accounts (ip, created_at);

-- Failed password sign-ins, for rate limiting
CREATE TABLE IF NOT EXISTS login_attempts (
    id     INTEGER PRIMARY KEY,
    login  TEXT NOT NULL,
    ip     TEXT,
    at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_login ON login_attempts (login, at);
CREATE INDEX IF NOT EXISTS idx_login_attempts_ip ON login_attempts (ip, at);

-- What a host calls the event, and who made it
ALTER TABLE events ADD COLUMN title TEXT;
ALTER TABLE events ADD COLUMN created_by TEXT;
