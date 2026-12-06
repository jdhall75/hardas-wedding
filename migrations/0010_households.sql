-- The invite list: households (who an invitation is addressed to) and the people in them.
-- This is the start of the guest lifecycle (invite -> RSVP -> seating -> photos -> thank you).
-- Seating lists (the guests table, one per function) are unchanged and keep working on their own.

CREATE TABLE IF NOT EXISTS households (
    id          INTEGER PRIMARY KEY,
    event       TEXT NOT NULL,
    name        TEXT NOT NULL,              -- "The Rao Family", as on the envelope
    name_key    TEXT NOT NULL,              -- normalized name: re-importing a CSV updates, not duplicates
    email       TEXT,                       -- where the invite and thank-you emails go
    phone       TEXT,
    address1    TEXT,                       -- mailing address, for printed invites and thank-you cards
    address2    TEXT,
    city        TEXT,
    region      TEXT,                       -- state / province / county
    postal      TEXT,
    country     TEXT,
    plus_ones   INTEGER NOT NULL DEFAULT 0, -- extra guests this household may bring (asked on the RSVP)
    rsvp_token  TEXT NOT NULL UNIQUE,       -- their personal RSVP link: only this household can answer
    created_at  INTEGER NOT NULL,           -- ms
    UNIQUE (event, name_key)
);

CREATE TABLE IF NOT EXISTS people (
    id            INTEGER PRIMARY KEY,
    event         TEXT NOT NULL,
    household_id  INTEGER NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,            -- "Asha Rao"
    search_key    TEXT NOT NULL,            -- normalizeName(name)
    position      INTEGER NOT NULL DEFAULT 0, -- order within the household, as entered
    UNIQUE (event, search_key)              -- one person per name per event, as on seating lists
);
CREATE INDEX IF NOT EXISTS idx_people_household ON people (household_id, position);
