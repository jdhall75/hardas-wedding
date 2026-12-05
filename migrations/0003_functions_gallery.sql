-- Multi-day weddings: a schedule of functions (Mehndi, Sangeet, Wedding, ...), each
-- optionally with its own seating chart, plus an index of photos for the guest gallery.
-- Safe to apply before the code that uses it: existing guests become function 0, the
-- single list the app used before functions existed.

CREATE TABLE IF NOT EXISTS functions (
    id         INTEGER PRIMARY KEY,
    event      TEXT NOT NULL,
    name       TEXT NOT NULL,
    starts_at  INTEGER NOT NULL,           -- ms since epoch (UTC); a function runs until the next one starts
    seating    INTEGER NOT NULL DEFAULT 0  -- 1 = guests look up a seat for this function
);
CREATE INDEX IF NOT EXISTS idx_functions_event ON functions (event, starts_at);

-- guests gain function_id; uniqueness is now per function (same person, different seat per day)
CREATE TABLE guests_new (
    id            INTEGER PRIMARY KEY,
    event         TEXT NOT NULL,
    function_id   INTEGER NOT NULL DEFAULT 0,
    display_name  TEXT NOT NULL,
    search_key    TEXT NOT NULL,
    table_name    TEXT NOT NULL,
    seat          TEXT,
    party         TEXT,
    UNIQUE (event, function_id, search_key)
);
INSERT INTO guests_new (id, event, function_id, display_name, search_key, table_name, seat, party)
    SELECT id, event, 0, display_name, search_key, table_name, seat, party FROM guests;
DROP TABLE guests;
ALTER TABLE guests_new RENAME TO guests;
CREATE INDEX IF NOT EXISTS idx_guests_event_fn_key ON guests (event, function_id, search_key);

-- One row per photo in R2 (the image itself stays in R2)
CREATE TABLE IF NOT EXISTS photos (
    key          TEXT PRIMARY KEY,          -- <event>/p/<reverse-time>-<rand>.jpg
    event        TEXT NOT NULL,
    thumb_key    TEXT,                      -- <event>/t/... small preview, if the phone sent one
    taken_at     INTEGER NOT NULL,          -- ms; decides which function the photo belongs to
    uploaded_at  INTEGER NOT NULL,          -- ms; gallery order and "new photos"
    bytes        INTEGER,
    uploader     TEXT,
    source       TEXT,                      -- front | back | library
    private      INTEGER NOT NULL DEFAULT 0,-- "just for the couple": never in the guest gallery
    hidden       INTEGER NOT NULL DEFAULT 0 -- hidden by the couple from the guest gallery
);
CREATE INDEX IF NOT EXISTS idx_photos_feed ON photos (event, uploaded_at DESC);
CREATE INDEX IF NOT EXISTS idx_photos_taken ON photos (event, taken_at);
