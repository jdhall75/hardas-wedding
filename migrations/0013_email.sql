-- Phase 3: invitations and reminders by email (Cloudflare Email Service, send_email binding).

-- The hosts' wording. Blank = Hostlane's default (src/lib/server/email.js).
ALTER TABLE events ADD COLUMN email_subject TEXT;   -- invitation subject line
ALTER TABLE events ADD COLUMN email_message TEXT;   -- a personal note from the hosts, shown above the RSVP button
ALTER TABLE events ADD COLUMN reply_to TEXT;        -- where guests' replies to the email go (the hosts' own address)

-- Every send attempt, kept so the hosts can see what went out, what failed and why.
CREATE TABLE IF NOT EXISTS email_log (
    id            INTEGER PRIMARY KEY,
    event         TEXT    NOT NULL,
    household_id  INTEGER REFERENCES households(id) ON DELETE CASCADE,
    kind          TEXT    NOT NULL,          -- 'invite' | 'reminder'
    to_email      TEXT    NOT NULL,
    status        TEXT    NOT NULL,          -- 'sent' | 'failed'
    error         TEXT,                      -- Cloudflare's error code when it failed, e.g. E_RECIPIENT_SUPPRESSED
    message_id    TEXT,                      -- Cloudflare's id when it was accepted
    sent_at       INTEGER NOT NULL           -- ms since epoch
);
CREATE INDEX IF NOT EXISTS idx_email_log_event ON email_log (event, household_id, sent_at);
