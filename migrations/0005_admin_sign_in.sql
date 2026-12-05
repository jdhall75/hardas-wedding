-- Admin sign-in (invite-only) with a one-time code by email or text message.
-- The ADMIN_TOKEN secret still works as the master key; these tables add per-event admins.
-- "login" is either a lowercased email address or an E.164 phone number (+15405551234).

-- Who may manage which event. role: owner (can add/remove people) | admin
CREATE TABLE IF NOT EXISTS admins (
    event     TEXT NOT NULL,
    login     TEXT NOT NULL,
    role      TEXT NOT NULL DEFAULT 'admin',
    added_at  INTEGER NOT NULL,
    added_by  TEXT,
    PRIMARY KEY (event, login)
);
CREATE INDEX IF NOT EXISTS idx_admins_login ON admins (login);

-- One row per code sent (also the rate-limit record).
--   email: code_hash is a keyed hash of the code we sent
--   sms:   Twilio Verify holds the code; code_hash is 'twilio' while it's live
-- code_hash is NULL once used or given up on.
CREATE TABLE IF NOT EXISTS login_codes (
    id          INTEGER PRIMARY KEY,
    login       TEXT NOT NULL,
    channel     TEXT NOT NULL DEFAULT 'email',   -- email | sms
    code_hash   TEXT,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    ip          TEXT
);
CREATE INDEX IF NOT EXISTS idx_login_codes_login ON login_codes (login, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_codes_ip ON login_codes (ip, created_at DESC);

-- Signed-in browsers. Only a hash of the cookie value is stored.
CREATE TABLE IF NOT EXISTS sessions (
    token_hash  TEXT PRIMARY KEY,
    login       TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    ua          TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_login ON sessions (login);
